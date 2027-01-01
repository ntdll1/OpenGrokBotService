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

import { BinaryReader, BinaryWriter, WireType } from "@bufbuild/protobuf";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  E4C9FC7_BROWSER_DRIVER_BOX_PATH,
  EXEC_PEER_TOKEN_HEADER,
  RemoteWorkerSandBox,
  RoutingWorkerSandBox,
  SAND_BOX_DISPLAY_HEADER,
  SAND_BOX_WINDOW_OWNER_HEADER,
  STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER,
  createBoxFileTooLargeError,
  createBoxFileUnreadableError,
  createDetachedSandContext,
  createOpenForeverBoxExtension,
  createOpenForeverBoxService,
  createSandProtectedPathError,
} from "../src/ogbs/box/remote-worker-sand-box.ts";
import {
  WorkerAccessError,
  WorkerPoolRegistry,
  normalizeWorkerEndpoint,
  type WorkerEndpoint,
} from "../src/ogbs/box/worker-pool-registry.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.3.0/m3-t1-grokbot-117-remote-box.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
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
  if (!pid || pid <= 0) {
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {}
  try {
    process.kill(pid, signal);
  } catch {}
}

// ============================================================================
// Binary ConnectRPC + Protobuf Wire Codec for Mock `:1337` & `:1339` Servers
// ============================================================================

const EXEC_SERVER_META_FIELDS = new Set<number>([1, 15, 19, 55, 57]);

// Minimal valid 1x1 PNG image bytes for browser-driver & ForeverBox screenshot tests
const TINY_1X1_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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
  if (raw.byteLength < 5) {
    throw new Error(`Invalid Connect streaming envelope length: ${raw.byteLength}`);
  }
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
  let workingDirectory = "/workspace";
  let toolCallId = "";
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (no === 1 && wt === WireType.LengthDelimited) command = r.string();
    else if (no === 2 && wt === WireType.LengthDelimited) workingDirectory = r.string();
    else if (no === 4 && wt === WireType.LengthDelimited) toolCallId = r.string();
    else r.skip(wt);
  }
  return { command, workingDirectory, toolCallId };
}

function decodeWriteArgs(bytes: Uint8Array): {
  path: string;
  data: Buffer;
  toolCallId: string;
} {
  const r = new BinaryReader(bytes);
  let filePath = "";
  let fileText: string | undefined;
  let fileBytes: Uint8Array | undefined;
  let toolCallId = "";
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (no === 1 && wt === WireType.LengthDelimited) filePath = r.string();
    else if (no === 2 && wt === WireType.LengthDelimited) fileText = r.string();
    else if (no === 3 && wt === WireType.LengthDelimited) toolCallId = r.string();
    else if (no === 5 && wt === WireType.LengthDelimited) fileBytes = r.bytes();
    else r.skip(wt);
  }
  const data =
    fileBytes !== undefined
      ? Buffer.from(fileBytes)
      : fileText !== undefined
        ? Buffer.from(fileText, "utf8")
        : Buffer.alloc(0);
  return { path: filePath, data, toolCallId };
}

function decodeReadOrLsArgs(bytes: Uint8Array): { path: string; toolCallId: string } {
  const r = new BinaryReader(bytes);
  let targetPath = "";
  let toolCallId = "";
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (no === 1 && wt === WireType.LengthDelimited) targetPath = r.string();
    else if ((no === 2 || no === 3) && wt === WireType.LengthDelimited && !toolCallId) {
      toolCallId = r.string();
    } else {
      r.skip(wt);
    }
  }
  return { path: targetPath, toolCallId };
}

function decodeUpdateEnvRequest(bytes: Uint8Array): {
  env: Record<string, string>;
  replace: boolean;
} {
  const r = new BinaryReader(bytes);
  const env: Record<string, string> = {};
  let replace = false;
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (no === 1 && wt === WireType.LengthDelimited) {
      const entryBytes = r.bytes();
      const er = new BinaryReader(entryBytes);
      let k = "";
      let v = "";
      while (er.pos < er.len) {
        const [eno, ewt] = er.tag();
        if (eno === 1 && ewt === WireType.LengthDelimited) k = er.string();
        else if (eno === 2 && ewt === WireType.LengthDelimited) v = er.string();
        else er.skip(ewt);
      }
      env[k] = v;
    } else if (no === 2 && wt === WireType.Varint) {
      replace = r.bool();
    } else {
      r.skip(wt);
    }
  }
  return { env, replace };
}

function decodeLoadMcpServersRequest(bytes: Uint8Array): {
  mcpConfigJson: string;
  removeMissing: boolean;
} {
  const r = new BinaryReader(bytes);
  let mcpConfigJson = "{}";
  let removeMissing = false;
  while (r.pos < r.len) {
    const [no, wt] = r.tag();
    if (no === 1 && wt === WireType.LengthDelimited) mcpConfigJson = r.string();
    else if (no === 2 && wt === WireType.Varint) removeMissing = r.bool();
    else r.skip(wt);
  }
  return { mcpConfigJson, removeMissing };
}

function encodeShellResultSuccess(exitCode: number, stdout: string, stderr = ""): Uint8Array {
  const ss = new BinaryWriter();
  ss.tag(3, WireType.Varint).int32(exitCode);
  if (stdout.length > 0) ss.tag(5, WireType.LengthDelimited).string(stdout);
  if (stderr.length > 0) ss.tag(6, WireType.LengthDelimited).string(stderr);
  const sr = new BinaryWriter();
  sr.tag(1, WireType.LengthDelimited).bytes(ss.finish());
  return sr.finish();
}

function encodeShellStreamFrames(
  id: number,
  exitCode: number,
  stdout: string,
  stderr = "",
): Buffer[] {
  const frames: Buffer[] = [];

  // 1. start event (field 4)
  const startStream = new BinaryWriter();
  startStream.tag(4, WireType.LengthDelimited).bytes(new Uint8Array(0));
  frames.push(wrapExecClientElement(id, 14, startStream.finish()));

  // 2. stdout event (field 1)
  if (stdout.length > 0) {
    const outMsg = new BinaryWriter();
    outMsg.tag(1, WireType.LengthDelimited).string(stdout);
    const outStream = new BinaryWriter();
    outStream.tag(1, WireType.LengthDelimited).bytes(outMsg.finish());
    frames.push(wrapExecClientElement(id, 14, outStream.finish()));
  }

  // 3. stderr event (field 2)
  if (stderr.length > 0) {
    const errMsg = new BinaryWriter();
    errMsg.tag(1, WireType.LengthDelimited).string(stderr);
    const errStream = new BinaryWriter();
    errStream.tag(2, WireType.LengthDelimited).bytes(errMsg.finish());
    frames.push(wrapExecClientElement(id, 14, errStream.finish()));
  }

  // 4. exit event (field 3)
  const exitMsg = new BinaryWriter();
  exitMsg.tag(1, WireType.Varint).uint32(exitCode >>> 0);
  exitMsg.tag(2, WireType.LengthDelimited).string("/workspace");
  exitMsg.tag(4, WireType.Varint).bool(false);
  const exitStream = new BinaryWriter();
  exitStream.tag(3, WireType.LengthDelimited).bytes(exitMsg.finish());
  frames.push(wrapExecClientElement(id, 14, exitStream.finish()));

  return frames;
}

function encodeWriteResultSuccess(): Uint8Array {
  const wr = new BinaryWriter();
  wr.tag(1, WireType.LengthDelimited).bytes(new Uint8Array(0));
  return wr.finish();
}

function encodeReadResultFileNotFound(boxPath: string): Uint8Array {
  const nf = new BinaryWriter();
  nf.tag(1, WireType.LengthDelimited).string(boxPath);
  const rr = new BinaryWriter();
  rr.tag(4, WireType.LengthDelimited).bytes(nf.finish());
  return rr.finish();
}

function encodeReadResultInvalidFile(boxPath: string, reason: string): Uint8Array {
  const inv = new BinaryWriter();
  inv.tag(1, WireType.LengthDelimited).string(boxPath);
  inv.tag(2, WireType.LengthDelimited).string(reason);
  const rr = new BinaryWriter();
  rr.tag(6, WireType.LengthDelimited).bytes(inv.finish());
  return rr.finish();
}

function encodeReadResultSuccess(input: {
  path: string;
  content?: string;
  data?: Uint8Array;
  fileSize: number;
  truncated?: boolean;
}): Uint8Array {
  const rs = new BinaryWriter();
  rs.tag(1, WireType.LengthDelimited).string(input.path);
  if (input.data !== undefined) {
    rs.tag(5, WireType.LengthDelimited).bytes(input.data);
  } else if (input.content !== undefined) {
    rs.tag(2, WireType.LengthDelimited).string(input.content);
  }
  rs.tag(4, WireType.Varint).int32(input.fileSize);
  if (input.truncated) {
    rs.tag(6, WireType.Varint).bool(true);
  }
  const rr = new BinaryWriter();
  rr.tag(1, WireType.LengthDelimited).bytes(rs.finish());
  return rr.finish();
}

function encodeLsResultSuccess(absPath: string, fileNames: string[], dirNames: string[] = []): Uint8Array {
  const node = new BinaryWriter();
  node.tag(1, WireType.LengthDelimited).string(absPath);
  for (const dirName of dirNames) {
    const childDir = new BinaryWriter();
    childDir.tag(1, WireType.LengthDelimited).string(path.posix.join(absPath, dirName));
    node.tag(2, WireType.LengthDelimited).bytes(childDir.finish());
  }
  for (const fileName of fileNames) {
    const fileMsg = new BinaryWriter();
    fileMsg.tag(1, WireType.LengthDelimited).string(fileName);
    node.tag(3, WireType.LengthDelimited).bytes(fileMsg.finish());
  }
  node.tag(4, WireType.Varint).bool(true);
  node.tag(6, WireType.Varint).int32(fileNames.length);

  const lsSuccess = new BinaryWriter();
  lsSuccess.tag(1, WireType.LengthDelimited).bytes(node.finish());

  const lsResult = new BinaryWriter();
  lsResult.tag(1, WireType.LengthDelimited).bytes(lsSuccess.finish());
  return lsResult.finish();
}

function encodeLsResultError(absPath: string, errMsg: string): Uint8Array {
  const lsErr = new BinaryWriter();
  lsErr.tag(1, WireType.LengthDelimited).string(absPath);
  lsErr.tag(2, WireType.LengthDelimited).string(errMsg);
  const lsResult = new BinaryWriter();
  lsResult.tag(2, WireType.LengthDelimited).bytes(lsErr.finish());
  return lsResult.finish();
}

function encodeComputerUseScreenshotSuccess(pngBytes: Buffer): Uint8Array {
  const cuSuccess = new BinaryWriter();
  cuSuccess.tag(1, WireType.Varint).int32(1);
  cuSuccess.tag(2, WireType.Varint).int32(4);
  cuSuccess.tag(3, WireType.LengthDelimited).string(pngBytes.toString("base64"));
  const cuResult = new BinaryWriter();
  cuResult.tag(1, WireType.LengthDelimited).bytes(cuSuccess.finish());
  return cuResult.finish();
}

// ============================================================================
// Realistic Mock `:1337` (`exec-daemon`) + `:1339` (`sand-window-router`) Pair
// ============================================================================

export interface RecordedDaemonRequest {
  surface: "exec-1337" | "router-1339";
  method: string;
  url: string;
  statusCode: number;
  authorization?: string;
  peerToken?: string;
  sandDisplay?: string;
  sandWindowOwner?: string;
  execCase?: number;
  shellCommand?: string;
  targetPath?: string;
}

export interface MockRemoteWorkerPairOptions {
  workerId: string;
  execToken?: string;
  execPeerToken?: string;
  gatewayToken?: string;
  seed520daedDriverModule?: boolean;
  seedFiles?: Record<string, string | Buffer>;
}

export interface MockRemoteWorkerPair {
  readonly worker: WorkerEndpoint;
  readonly workerRootDir: string;
  readonly requests: RecordedDaemonRequest[];
  readonly primaryEnvUpdates: Array<{ env: Record<string, string>; replace: boolean }>;
  readonly forkEnvUpdates: Map<number, Array<{ env: Record<string, string>; replace: boolean }>>;
  readonly loadedMcpConfigs: Array<{ surface: string; display: number; mcpConfigJson: string }>;
  bootstrapExecCount: number;
  writeVirtualFile(boxPath: string, content: string | Buffer): void;
  readVirtualFile(boxPath: string): Buffer | undefined;
  existsVirtualFile(boxPath: string): boolean;
  deleteVirtualFile(boxPath: string): void;
  close(): Promise<void>;
}

async function bindUnreservedServer(handler: http.RequestListener): Promise<{
  server: http.Server;
  port: number;
}> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const server = http.createServer(handler);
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
    return { server, port: addr.port };
  }
  throw new Error("Failed to bind unreserved 127.0.0.1:0 port");
}

function tokensEqualConstantTime(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length === 0 || ab.length !== bb.length) {
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

const MOCK_520DAED_DRIVER_HASH = "d40b1725cca66bdf";
const MOCK_520DAED_DRIVER_BOX_PATH = `/tmp/.sand-browser/driver-${MOCK_520DAED_DRIVER_HASH}.mjs`;
const MOCK_520DAED_DRIVER_SOURCE_ESM = `// 520daed verified sand-browser-driver.mjs
export const VERIFIED_520DAED_DRIVER = true;
const RESULT_MARKER = "__SAND_BROWSER_RESULT__";
process.stdout.write(RESULT_MARKER + JSON.stringify({ ok: true, summary: "520daed-driver-ready" }) + "\\n");
`;

async function startMockRemoteWorkerPair(
  options: MockRemoteWorkerPairOptions,
): Promise<MockRemoteWorkerPair> {
  const workerRootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `ogbs-mock-worker-${options.workerId}-`),
  );
  const execToken = options.execToken ?? "local";
  const execPeerToken = options.execPeerToken;
  const gatewayToken = options.gatewayToken ?? `gw-${options.workerId}`;

  const toHostPath = (boxPosixPath: string): string => {
    const normalized = path.posix.resolve("/", boxPosixPath);
    const rel = normalized.replace(/^\/+/, "");
    const resolved = path.resolve(workerRootDir, rel);
    const checkRel = path.relative(workerRootDir, resolved);
    if (checkRel.startsWith("..") || path.isAbsolute(checkRel)) {
      throw new Error(`Virtual worker path escaped root: ${boxPosixPath}`);
    }
    return resolved;
  };

  const writeVirtualFile = (boxPath: string, content: string | Buffer): void => {
    const target = toHostPath(boxPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? Buffer.from(content, "utf8") : content);
  };

  const readVirtualFile = (boxPath: string): Buffer | undefined => {
    const target = toHostPath(boxPath);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return undefined;
    }
    return fs.readFileSync(target);
  };

  const existsVirtualFile = (boxPath: string): boolean => {
    return fs.existsSync(toHostPath(boxPath));
  };

  const deleteVirtualFile = (boxPath: string): void => {
    fs.rmSync(toHostPath(boxPath), { recursive: true, force: true });
  };

  // Seed virtual container directories
  fs.mkdirSync(toHostPath("/workspace"), { recursive: true });
  fs.mkdirSync(toHostPath("/tmp"), { recursive: true });

  if (options.seed520daedDriverModule !== false) {
    const cjsModuleContent = [
      `"use strict";`,
      `exports.SAND_BROWSER_DRIVER_BOX_DIR = "/tmp/.sand-browser";`,
      `exports.SAND_BROWSER_DRIVER_BOX_PATH = ${JSON.stringify(MOCK_520DAED_DRIVER_BOX_PATH)};`,
      `exports.SAND_BROWSER_DRIVER_SOURCE = ${JSON.stringify(MOCK_520DAED_DRIVER_SOURCE_ESM)};`,
      `exports.SAND_BROWSER_VERIFIED_DRIVER_SESSION_COMMAND = "node " + ${JSON.stringify(MOCK_520DAED_DRIVER_BOX_PATH)} + " --stdin --session";`,
    ].join("\n");
    writeVirtualFile("/opt/sand/sand-host/sand-browser-driver-source.cjs", cjsModuleContent);
  }

  for (const [k, v] of Object.entries(options.seedFiles ?? {})) {
    writeVirtualFile(k, v);
  }

  const requests: RecordedDaemonRequest[] = [];
  const primaryEnvUpdates: Array<{ env: Record<string, string>; replace: boolean }> = [];
  const forkEnvUpdates = new Map<number, Array<{ env: Record<string, string>; replace: boolean }>>();
  const loadedMcpConfigs: Array<{ surface: string; display: number; mcpConfigJson: string }> = [];

  const state = {
    bootstrapExecCount: 0,
  };

  const unquoteSingle = (s: string): string => {
    const trimmed = s.trim();
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replaceAll(`'\\''`, "'");
    }
    return trimmed;
  };

  const executeVirtualShellCommand = (
    command: string,
    toolCallId: string,
    display: number,
  ): { exitCode: number; stdout: string; stderr: string } => {
    // 1. 520daed browser-driver bootstrap command
    if (
      toolCallId === "ogbs-bootstrap-browser-driver" ||
      command.includes("OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER")
    ) {
      const targetVirtualPath = E4C9FC7_BROWSER_DRIVER_BOX_PATH;
      const existing = readVirtualFile(targetVirtualPath);
      if (
        existing &&
        existing.byteLength > 0 &&
        !existing.toString("utf8").includes("OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER")
      ) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      state.bootstrapExecCount += 1;
      const srcHostPath = toHostPath("/opt/sand/sand-host/sand-browser-driver-source.cjs");
      const targetHostPath = toHostPath(targetVirtualPath);
      const native520HostPath = toHostPath(MOCK_520DAED_DRIVER_BOX_PATH);
      fs.mkdirSync(path.dirname(targetHostPath), { recursive: true });

      if (fs.existsSync(srcHostPath)) {
        const rawMod = fs.readFileSync(srcHostPath, "utf8");
        const sandboxExports: Record<string, any> = {};
        const fn = new Function("exports", rawMod);
        fn(sandboxExports);
        const driverSrc = String(sandboxExports.SAND_BROWSER_DRIVER_SOURCE ?? "");
        if (!fs.existsSync(native520HostPath)) {
          fs.writeFileSync(native520HostPath, driverSrc, "utf8");
        }
        fs.writeFileSync(targetHostPath, driverSrc, "utf8");
      } else {
        fs.writeFileSync(
          targetHostPath,
          `process.stdout.write("__SAND_BROWSER_RESULT__" + JSON.stringify({ ok: false, infra: true, error: "missing 520daed module" }) + "\\n");\n`,
          "utf8",
        );
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    // 2. Binary download fallback (`ogbs-download-binary-fallback`)
    const unwrappedScript = command.startsWith("bash -lc ")
      ? unquoteSingle(command.slice("bash -lc ".length))
      : command;
    if (
      toolCallId === "ogbs-download-binary-fallback" ||
      unwrappedScript.includes("base64 <")
    ) {
      const m2 = unwrappedScript.match(/base64 < ('(?:[^']|'\\'')*')/);
      const vPath = m2?.[1] ? unquoteSingle(m2[1]) : "";
      const limitMatch = unwrappedScript.match(/-gt (\d+)/);
      const buf = vPath ? readVirtualFile(vPath) : undefined;
      if (!buf) return { exitCode: 44, stdout: "", stderr: "" };
      if (limitMatch?.[1]) {
        const maxB = Number.parseInt(limitMatch[1], 10);
        if (buf.byteLength > maxB) {
          return { exitCode: 45, stdout: "", stderr: String(buf.byteLength) };
        }
      }
      return { exitCode: 0, stdout: `${buf.toString("base64")}\n`, stderr: "" };
    }

    // 3. `uploadFileViaExecDaemon` atomic `mkdir -p`, `mv -f`, `rm -f` wrapped in `bash -lc '...'`
    if (command.startsWith("bash -lc ")) {
      const inner = unquoteSingle(command.slice("bash -lc ".length));
      if (inner.startsWith("mkdir -p -- ")) {
        const dirPath = unquoteSingle(inner.slice("mkdir -p -- ".length));
        fs.mkdirSync(toHostPath(dirPath), { recursive: true });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (inner.startsWith("rm -f -- ")) {
        const rmPath = unquoteSingle(inner.slice("rm -f -- ".length));
        deleteVirtualFile(rmPath);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (inner.startsWith("mv -f -- ")) {
        const rest = inner.slice("mv -f -- ".length).trim();
        const parts = [...rest.matchAll(/'(?:[^']|'\\'')*'/g)].map((m) => unquoteSingle(m[0]));
        if (parts.length === 2) {
          const srcH = toHostPath(parts[0]!);
          const dstH = toHostPath(parts[1]!);
          fs.mkdirSync(path.dirname(dstH), { recursive: true });
          fs.renameSync(srcH, dstH);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
    }

    // 4. `start-window` & `stop-window` & `window-owner-check`
    // Note: `scriptDyingWithLockHolder` appends ` 9>&-` after `start-window <display> [ownerToken]`!
    if (command.includes("/usr/local/bin/start-window")) {
      const mStart = command.match(
        /\/usr\/local\/bin\/start-window\s+(\d+)(?:\s+([A-Za-z0-9_-]+))?(?=\s+9>&-|\s*[;&|]|$)/,
      );
      if (mStart) {
        const winIdx = Number.parseInt(mStart[1]!, 10);
        const explicitOwnerTok = mStart[2];
        if (explicitOwnerTok) {
          writeVirtualFile(`/tmp/sand-window-tokens.d/${winIdx}`, explicitOwnerTok);
        } else if (!existsVirtualFile(`/tmp/sand-window-tokens.d/${winIdx}`)) {
          writeVirtualFile(`/tmp/sand-window-tokens.d/${winIdx}`, `auto-owner-win-${winIdx}`);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
    }

    if (command.includes("/usr/local/bin/stop-window")) {
      const mStop = command.match(/\/usr\/local\/bin\/stop-window\s+(\d+)/);
      if (mStop) {
        const winIdx = Number.parseInt(mStop[1]!, 10);
        deleteVirtualFile(`/tmp/sand-window-tokens.d/${winIdx}`);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }

    if (toolCallId === "sand-window-owner-check") {
      const mDisp = command.match(/\/tmp\/sand-window-tokens\.d\/(\d+)/);
      const mExpected = command.match(/\[ "\$t" = "([^"]+)" \]/);
      if (mDisp && mExpected) {
        const actual = readVirtualFile(`/tmp/sand-window-tokens.d/${mDisp[1]!}`)
          ?.toString("utf8")
          .trim();
        return { exitCode: actual === mExpected[1] ? 0 : 1, stdout: "", stderr: "" };
      }
    }

    // 5. `SandBrowserDriver` invocation (`node /tmp/.sand-browser/driver-*.mjs <base64>`)
    const driverMatch = command.match(/^node\s+(\/tmp\/\.sand-browser\/driver-[A-Za-z0-9_-]+\.mjs)\s+([A-Za-z0-9+/=]+)$/);
    if (driverMatch) {
      const driverVirtualPath = driverMatch[1]!;
      const encodedReq = driverMatch[2]!;
      const driverBuf = readVirtualFile(driverVirtualPath);
      if (!driverBuf || driverBuf.toString("utf8").includes("OGBS_STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER")) {
        return {
          exitCode: 0,
          stdout: "",
          stderr: "driver file missing or unbootstrapped placeholder",
        };
      }
      const reqJson = JSON.parse(Buffer.from(encodedReq, "base64").toString("utf8")) as Record<
        string,
        any
      >;
      if (typeof reqJson.screenshotPath === "string" && reqJson.screenshotPath.length > 0) {
        writeVirtualFile(reqJson.screenshotPath, TINY_1X1_PNG_BYTES);
      }
      const driverPayload = {
        ok: true,
        summary: `Executed ${String(reqJson.op)} on display :${String(reqJson.display)} (cdpPort=${String(reqJson.cdpPort)})`,
        url: String(reqJson.url ?? "https://sandbox.internal.test/ready"),
        title: `Worker ${options.workerId} Chromium :${String(reqJson.display)}`,
        data: { workerId: options.workerId, op: reqJson.op, display: reqJson.display },
        screenshot: Boolean(reqJson.screenshotPath),
        opDurationMs: 7,
        connectMs: 2,
        screenshotMs: reqJson.screenshotPath ? 3 : 0,
      };
      return {
        exitCode: 0,
        stdout: `__SAND_BROWSER_RESULT__${JSON.stringify(driverPayload)}\n`,
        stderr: "",
      };
    }

    // 6. General agent `Shell` tool commands (e.g. `uname`, `cat /workspace/...`, `echo ...`)
    if (command.includes("/workspace/worker-node-info.txt")) {
      const info =
        readVirtualFile("/workspace/worker-node-info.txt")?.toString("utf8").trim() ??
        `worker=${options.workerId}`;
      return {
        exitCode: 0,
        stdout: `${options.workerId} (display=:${display})\n${info}\n`,
        stderr: "",
      };
    }

    return {
      exitCode: 0,
      stdout: `[${options.workerId}:display-${display}] ${command}\n`,
      stderr: "",
    };
  };

  const handleDaemonRequest = (
    surface: "exec-1337" | "router-1339",
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      const peerHeader =
        typeof req.headers[EXEC_PEER_TOKEN_HEADER] === "string"
          ? (req.headers[EXEC_PEER_TOKEN_HEADER] as string)
          : undefined;
      const displayHeader =
        typeof req.headers[SAND_BOX_DISPLAY_HEADER] === "string"
          ? (req.headers[SAND_BOX_DISPLAY_HEADER] as string)
          : undefined;
      const ownerHeader =
        typeof req.headers[SAND_BOX_WINDOW_OWNER_HEADER] === "string"
          ? (req.headers[SAND_BOX_WINDOW_OWNER_HEADER] as string)
          : undefined;

      const recordAndRespondError = (statusCode: 401 | 403 | 404, message: string) => {
        requests.push({
          surface,
          method: req.method ?? "POST",
          url: req.url ?? "/",
          statusCode,
          authorization: authHeader,
          peerToken: peerHeader,
          sandDisplay: displayHeader,
          sandWindowOwner: ownerHeader,
        });
        res.writeHead(statusCode, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: statusCode === 401 ? "unauthenticated" : statusCode === 403 ? "permission_denied" : "not_found",
            message,
          }),
        );
      };

      // Strict 1: Enforce `Authorization: Bearer <execToken>` on BOTH `:1337` and `:1339`
      if (authHeader !== `Bearer ${execToken}`) {
        recordAndRespondError(401, `${surface}: invalid or missing Authorization Bearer token`);
        return;
      }

      // Strict 2: Enforce `x-exec-daemon-peer-token` on BOTH `:1337` and `:1339` when armed
      if (execPeerToken !== undefined && !tokensEqualConstantTime(peerHeader, execPeerToken)) {
        recordAndRespondError(
          401,
          `${surface}: missing or mismatched ${EXEC_PEER_TOKEN_HEADER}`,
        );
        return;
      }

      // Strict 3: On `:1339` (`sand-window-router`), enforce `x-sand-display` + `x-sand-window-owner` for `display >= 2`
      let displayNum = 1;
      if (surface === "router-1339") {
        const parsedDisp = Number.parseInt(displayHeader ?? "1", 10);
        displayNum = Number.isInteger(parsedDisp) ? parsedDisp : 1;
        if (displayNum >= 2) {
          const boundToken = readVirtualFile(`/tmp/sand-window-tokens.d/${displayNum}`)
            ?.toString("utf8")
            .trim();
          if (!boundToken || !tokensEqualConstantTime(ownerHeader, boundToken)) {
            recordAndRespondError(
              403,
              `sand-window-router: forbidden (display :${displayNum} owner-token mismatch)`,
            );
            return;
          }
        }
      }

      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";

      if (urlPath === "/agent.v1.ControlService/Ping") {
        requests.push({
          surface,
          method: req.method ?? "POST",
          url: urlPath,
          statusCode: 200,
          authorization: authHeader,
          peerToken: peerHeader,
          sandDisplay: displayHeader,
          sandWindowOwner: ownerHeader,
        });
        res.writeHead(200, { "content-type": "application/proto" });
        res.end(Buffer.alloc(0));
        return;
      }

      if (urlPath === "/agent.v1.ControlService/UpdateEnvironmentVariables") {
        const decoded = decodeUpdateEnvRequest(rawBody);
        if (surface === "router-1339" && displayNum >= 2) {
          const list = forkEnvUpdates.get(displayNum) ?? [];
          list.push(decoded);
          forkEnvUpdates.set(displayNum, list);
        } else {
          primaryEnvUpdates.push(decoded);
        }
        requests.push({
          surface,
          method: req.method ?? "POST",
          url: urlPath,
          statusCode: 200,
          authorization: authHeader,
          peerToken: peerHeader,
          sandDisplay: displayHeader,
          sandWindowOwner: ownerHeader,
        });
        const resp = new BinaryWriter();
        resp.tag(1, WireType.Varint).uint32(Object.keys(decoded.env).length);
        res.writeHead(200, { "content-type": "application/proto" });
        res.end(Buffer.from(resp.finish()));
        return;
      }

      if (urlPath === "/agent.v1.ControlService/LoadMcpServers") {
        const decoded = decodeLoadMcpServersRequest(rawBody);
        loadedMcpConfigs.push({
          surface,
          display: displayNum,
          mcpConfigJson: decoded.mcpConfigJson,
        });
        let serverNames: string[] = [];
        try {
          const parsed = JSON.parse(decoded.mcpConfigJson) as { mcpServers?: Record<string, unknown> };
          serverNames = Object.keys(parsed.mcpServers ?? parsed);
        } catch {}
        requests.push({
          surface,
          method: req.method ?? "POST",
          url: urlPath,
          statusCode: 200,
          authorization: authHeader,
          peerToken: peerHeader,
          sandDisplay: displayHeader,
          sandWindowOwner: ownerHeader,
        });
        const resp = new BinaryWriter();
        for (const name of serverNames) {
          resp.tag(1, WireType.LengthDelimited).string(name);
        }
        res.writeHead(200, { "content-type": "application/proto" });
        res.end(Buffer.from(resp.finish()));
        return;
      }

      if (urlPath === "/agent.v1.ExecService/Exec") {
        const { id, caseFieldNo, payload } = decodeExecServerEnvelope(rawBody);
        let shellCommand: string | undefined;
        let targetPath: string | undefined;
        const responseFrames: Buffer[] = [];

        if (caseFieldNo === 2) {
          // `shellArgs` -> `shellResult` (field 2)
          const args = decodeShellArgs(payload);
          shellCommand = args.command;
          const out = executeVirtualShellCommand(args.command, args.toolCallId, displayNum);
          responseFrames.push(
            wrapExecClientElement(
              id,
              2,
              encodeShellResultSuccess(out.exitCode, out.stdout, out.stderr),
            ),
          );
        } else if (caseFieldNo === 14) {
          // `shellStreamArgs` -> `shellStream` (field 14, used by SandAgentRunner `Shell` tool)
          const args = decodeShellArgs(payload);
          shellCommand = args.command;
          const out = executeVirtualShellCommand(args.command, args.toolCallId, displayNum);
          responseFrames.push(
            ...encodeShellStreamFrames(id, out.exitCode, out.stdout, out.stderr),
          );
        } else if (caseFieldNo === 3) {
          // `writeArgs` -> `writeResult` (field 3)
          const args = decodeWriteArgs(payload);
          targetPath = args.path;
          writeVirtualFile(args.path, args.data);
          responseFrames.push(wrapExecClientElement(id, 3, encodeWriteResultSuccess()));
        } else if (caseFieldNo === 7 || caseFieldNo === 29) {
          // `readArgs` (7) / `redactedReadArgs` (29)
          const args = decodeReadOrLsArgs(payload);
          targetPath = args.path;
          const resultFieldNo = caseFieldNo === 29 ? 29 : 7;
          const fileBuf = readVirtualFile(args.path);
          if (fileBuf === undefined) {
            responseFrames.push(
              wrapExecClientElement(id, resultFieldNo, encodeReadResultFileNotFound(args.path)),
            );
          } else if (args.path.endsWith(".rawbin")) {
            // Simulate `/exec-daemon` `buildBinaryFileRejection` (`invalidFile`) for arbitrary binary files
            responseFrames.push(
              wrapExecClientElement(
                id,
                resultFieldNo,
                encodeReadResultInvalidFile(args.path, "binary file unsupported in text Read"),
              ),
            );
          } else if (args.path.endsWith(".png") || args.path.endsWith(".pdf")) {
            responseFrames.push(
              wrapExecClientElement(
                id,
                resultFieldNo,
                encodeReadResultSuccess({
                  path: args.path,
                  data: fileBuf,
                  fileSize: fileBuf.byteLength,
                }),
              ),
            );
          } else {
            responseFrames.push(
              wrapExecClientElement(
                id,
                resultFieldNo,
                encodeReadResultSuccess({
                  path: args.path,
                  content: fileBuf.toString("utf8"),
                  fileSize: fileBuf.byteLength,
                }),
              ),
            );
          }
        } else if (caseFieldNo === 8) {
          // `lsArgs` -> `lsResult` (field 8)
          const args = decodeReadOrLsArgs(payload);
          targetPath = args.path;
          const hostDir = toHostPath(args.path);
          if (!fs.existsSync(hostDir) || !fs.statSync(hostDir).isDirectory()) {
            responseFrames.push(
              wrapExecClientElement(id, 8, encodeLsResultError(args.path, "ENOENT")),
            );
          } else {
            const entries = fs.readdirSync(hostDir, { withFileTypes: true });
            const files = entries.filter((e) => e.isFile()).map((e) => e.name);
            const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
            responseFrames.push(
              wrapExecClientElement(id, 8, encodeLsResultSuccess(args.path, files, dirs)),
            );
          }
        } else if (caseFieldNo === 22) {
          // `computerUseArgs` -> `computerUseResult` (field 22)
          responseFrames.push(
            wrapExecClientElement(id, 22, encodeComputerUseScreenshotSuccess(TINY_1X1_PNG_BYTES)),
          );
        }

        requests.push({
          surface,
          method: req.method ?? "POST",
          url: urlPath,
          statusCode: 200,
          authorization: authHeader,
          peerToken: peerHeader,
          sandDisplay: displayHeader,
          sandWindowOwner: ownerHeader,
          execCase: caseFieldNo,
          shellCommand,
          targetPath,
        });

        res.writeHead(200, { "content-type": "application/connect+proto" });
        for (const frame of responseFrames) {
          res.write(frame);
        }
        res.end(wrapConnectFrame(0x02, Buffer.from("{}")));
        return;
      }

      recordAndRespondError(404, `Unhandled mock daemon route: ${urlPath}`);
    });
  };

  const execBound = await bindUnreservedServer((req, res) =>
    handleDaemonRequest("exec-1337", req, res),
  );
  const routerBound = await bindUnreservedServer((req, res) =>
    handleDaemonRequest("router-1339", req, res),
  );

  const worker = normalizeWorkerEndpoint({
    workerId: options.workerId,
    host: "127.0.0.1",
    execPort: execBound.port,
    windowRouterPort: routerBound.port,
    gatewayPort: 21340,
    vncPort: 26080,
    forkVncPort: 26081,
    execToken,
    ...(execPeerToken !== undefined ? { execPeerToken } : {}),
    gatewayToken,
  });

  return {
    worker,
    workerRootDir,
    requests,
    primaryEnvUpdates,
    forkEnvUpdates,
    loadedMcpConfigs,
    get bootstrapExecCount() {
      return state.bootstrapExecCount;
    },
    writeVirtualFile,
    readVirtualFile,
    existsVirtualFile,
    deleteVirtualFile,
    async close() {
      execBound.server.closeAllConnections?.();
      routerBound.server.closeAllConnections?.();
      await Promise.all([
        new Promise<void>((resolve) => execBound.server.close(() => resolve())),
        new Promise<void>((resolve) => routerBound.server.close(() => resolve())),
      ]);
      fs.rmSync(workerRootDir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// Local Mock OpenAI `/v1/chat/completions` SSE Server & ConnectRPC Helpers
// ============================================================================

interface CapturedOpenAIRequest {
  body: {
    model?: string;
    messages?: OpenAIChatRequestMessage[];
    tools?: Array<{ type: string; function: { name: string; parameters?: Record<string, unknown> } }>;
  };
}

type OpenAISseHandler = (
  captured: CapturedOpenAIRequest,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void | Promise<void>;

async function startLocalMockOpenAIServer() {
  const agentTurnRequests: CapturedOpenAIRequest[] = [];
  const handlerErrors: unknown[] = [];
  let activeHandler: OpenAISseHandler | undefined;

  const { server, port } = await bindUnreservedServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rawText = Buffer.concat(chunks).toString("utf8");
      const parsed = (rawText.length > 0 ? JSON.parse(rawText) : {}) as CapturedOpenAIRequest["body"];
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
            usage: { prompt_tokens: 12, completion_tokens: 1, total_tokens: 13 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const captured: CapturedOpenAIRequest = { body: parsed };
      agentTurnRequests.push(captured);
      if (!activeHandler) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "No activeHandler configured" } }));
        return;
      }
      void (async () => {
        await activeHandler!(captured, req, res);
      })().catch((err) => {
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

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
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

function writeToolCallSse(
  res: http.ServerResponse,
  callId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
): void {
  const argsJson = JSON.stringify(argsObj);
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-${callId}`,
      model: "gpt-4.1",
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
                function: { name: toolName, arguments: argsJson },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 240, completion_tokens: 32, total_tokens: 272 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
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
      usage: { prompt_tokens: 260, completion_tokens: 6, total_tokens: 266 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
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
  assert.equal(loginRes.status, 200);

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const payload = (await pollRes.json()) as { accessToken: string };
  assert.ok(payload.accessToken && payload.accessToken.length > 16);
  return payload.accessToken;
}

function decodeBase64JsonBody(rawBody: unknown): Record<string, unknown> {
  if (typeof rawBody !== "string" || rawBody.length === 0) {
    return {};
  }
  try {
    return JSON.parse(Buffer.from(rawBody, "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// ============================================================================
// M3-T1 Test Suite
// ============================================================================

describe("M3-T1: RemoteWorkerSandBox (:1337/:1339), 520daed Browser Driver Bootstrap, Multi-Tenant RoutingWorkerSandBox & Real Grok Bot 1.17.0 UI", () => {
  let tmpRoot: string;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3-t1-suite-"));
  });

  after(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. RemoteWorkerSandBox primary :1337 endpoint enforces Bearer + x-exec-daemon-peer-token, uploads & downloads across hosts with zero Host-A disk reads, enforces maxBytes/protectedBoxPaths, and runs watchdog with peer token", async (t) => {
    const mockWorker = await startMockRemoteWorkerPair({
      workerId: "worker-primary-01",
      execToken: "exec-secret-01",
      execPeerToken: "peer-secret-520daed-01",
      seedFiles: {
        // Seed `/etc/hosts` inside remote worker with distinctive Host-B content
        // to prove `downloadFile("/etc/hosts")` NEVER reads Host-A's local `/etc/hosts`!
        "/etc/hosts": "10.99.88.77 remote-worker-b.sandbox.internal\n",
        "/workspace/binary/payload.rawbin": Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0xfe, 0xed]),
        "/cursor/secret.db": "SUPER_SECRET_SQLITE_BYTES",
        "/cursor/skills/remote-audit/SKILL.md": "# Remote Audit Skill\nAllowed store tree.",
      },
    });
    t.after(async () => {
      await mockWorker.close();
    });

    const ctx = createDetachedSandContext("m3-t1-test-1");

    // 1a. Missing or wrong `execPeerToken` / `execToken` is rejected with 401 by `:1337`
    const missingPeerWorker = normalizeWorkerEndpoint({
      ...mockWorker.worker,
      execPeerToken: undefined,
    });
    assert.deepEqual(new RemoteWorkerSandBox(missingPeerWorker).peerAuthHeaders(), {});

    const unauthBox = new RemoteWorkerSandBox(missingPeerWorker, {
      readyTimeoutMs: 350,
      pollIntervalMs: 60,
    });
    t.after(async () => {
      await unauthBox.dispose();
    });
    await assert.rejects(
      () => unauthBox.ensureReady(ctx, "agent-unauth"),
      /not ready within 350ms/,
      "Missing x-exec-daemon-peer-token must be rejected (401) by armed :1337 exec-daemon",
    );
    assert.equal(
      mockWorker.requests.some(
        (r) => r.surface === "exec-1337" && r.statusCode === 401 && r.peerToken === undefined,
      ),
      true,
    );

    const wrongBearerBox = new RemoteWorkerSandBox(
      normalizeWorkerEndpoint({ ...mockWorker.worker, execToken: "wrong-bearer" }),
      { readyTimeoutMs: 280, pollIntervalMs: 60 },
    );
    t.after(async () => {
      await wrongBearerBox.dispose();
    });
    await assert.rejects(() => wrongBearerBox.ensureReady(ctx, "agent-wrong-bearer"));

    // 1b. Authenticated `RemoteWorkerSandBox` connects cleanly, runs watchdog with peer token, and uploads/downloads
    const watchdogReports: any[] = [];
    const box = new RemoteWorkerSandBox(mockWorker.worker, {
      protectedBoxPaths: ["/cursor"],
      watchdogIntervalMs: 90,
      telemetry: {
        reportDaemonPing: (report: unknown) => watchdogReports.push(report),
      },
    });
    t.after(async () => {
      await box.dispose();
    });

    assert.deepEqual(box.peerAuthHeaders(), {
      [EXEC_PEER_TOKEN_HEADER]: "peer-secret-520daed-01",
    });
    assert.deepEqual(box.primaryEndpoint(), {
      host: "127.0.0.1",
      port: mockWorker.worker.execPort,
      authToken: "exec-secret-01",
      headers: { [EXEC_PEER_TOKEN_HEADER]: "peer-secret-520daed-01" },
    });

    const reqCountBeforeReady = mockWorker.requests.length;
    const readyConn = await box.ensureReady(ctx, "agent-alpha");
    assert.equal(readyConn.vncUrl, "http://127.0.0.1:26080/vnc.html");
    assert.equal(box.isBrowserDriverBootstrapped(), true);

    // Let `daemonWatchdog` fire at least one background ping and verify 200 OK with peer token
    await waitFor(
      () =>
        mockWorker.requests
          .slice(reqCountBeforeReady)
          .filter((r) => r.surface === "exec-1337" && r.url === "/agent.v1.ControlService/Ping" && r.statusCode === 200)
          .length >= 2,
      2_500,
      40,
      "daemonWatchdog background ping over :1337 with x-exec-daemon-peer-token",
    );

    const postAuthRequests = mockWorker.requests.slice(reqCountBeforeReady);
    for (const r of postAuthRequests) {
      assert.equal(r.statusCode, 200);
      assert.equal(r.authorization, "Bearer exec-secret-01");
      assert.equal(r.peerToken, "peer-secret-520daed-01");
    }

    // 1c. `uploadFile` stages bytes on remote worker container, zero Host-A `/workspace` writes
    const payload = Buffer.from(JSON.stringify({ ok: true, rows: [1, 2, 3, 4] }), "utf8");
    await box.uploadFile(ctx, "agent-alpha", "reports/summary.json", payload);
    assert.deepEqual(mockWorker.readVirtualFile("/workspace/reports/summary.json"), payload);
    assert.equal(fs.existsSync("/workspace/reports/summary.json"), false);

    // 1d. `downloadFile` reads remote worker bytes over `:1337` (NEVER Host-A's `/etc/hosts`!)
    const downloadedSummary = await box.downloadFile(ctx, "agent-alpha", "reports/summary.json");
    assert.deepEqual(downloadedSummary, payload);

    const hostALocalHosts = fs.readFileSync("/etc/hosts", "utf8");
    const remoteHosts = (await box.downloadFile(ctx, "agent-alpha", "/etc/hosts")).toString("utf8");
    assert.equal(remoteHosts, "10.99.88.77 remote-worker-b.sandbox.internal\n");
    assert.notEqual(remoteHosts, hostALocalHosts, "Must never read Host-A local /etc/hosts");

    // 1e. Binary fallback (`invalidFile` from text Read -> `:1337` raw bytes fallback)
    const rawBin = await box.downloadFile(ctx, "agent-alpha", "/workspace/binary/payload.rawbin");
    assert.deepEqual(rawBin, Buffer.from([0x00, 0xff, 0x89, 0x50, 0x4e, 0x47, 0xfe, 0xed]));

    // 1f. `maxBytes` enforcement throws native `BoxFileTooLargeError` (preserving `instanceof`)
    const nativeTooLargeSample = await createBoxFileTooLargeError("sample");
    await assert.rejects(
      () => box.downloadFile(ctx, "agent-alpha", "reports/summary.json", { maxBytes: 8 }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, nativeTooLargeSample.constructor);
        assert.match(err.message, /over the 8-byte limit/);
        return true;
      },
    );

    // Also enforce `maxBytes` on binary fallback path
    await assert.rejects(
      () =>
        box.downloadFile(ctx, "agent-alpha", "/workspace/binary/payload.rawbin", {
          maxBytes: 4,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, nativeTooLargeSample.constructor);
        return true;
      },
    );

    // 1g. Missing file throws native `BoxFileUnreadableError` (required by `SharedDesktopSandBox`)
    const nativeUnreadableSample = await createBoxFileUnreadableError("sample");
    await assert.rejects(
      () => box.downloadFile(ctx, "agent-alpha", "/workspace/does-not-exist.txt"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, nativeUnreadableSample.constructor);
        return true;
      },
    );

    // 1h. `assertFileReadAllowed` blocks protected DB paths lexically while allowing readable skill store trees
    const nativeProtectedSample = await createSandProtectedPathError("sample");
    await assert.rejects(
      () => box.downloadFile(ctx, "agent-alpha", "/cursor/secret.db"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.constructor, nativeProtectedSample.constructor);
        return true;
      },
    );
    const allowedSkill = await box.downloadFile(
      ctx,
      "agent-alpha",
      "/cursor/skills/remote-audit/SKILL.md",
    );
    assert.match(allowedSkill.toString("utf8"), /Remote Audit Skill/);

    // 1i. `loadMcpServers` & `mcpResourceAccessor` route through `:1337` with `peerAuthHeaders`
    const loadedNames = await box.loadMcpServers(
      ctx,
      JSON.stringify({ mcpServers: { "custom-metrics": { command: "node", args: ["srv.js"] } } }),
    );
    assert.deepEqual(loadedNames, ["custom-metrics"]);
    const mcpAcc = await box.mcpResourceAccessor(ctx);
    assert.equal(typeof mcpAcc.get, "function");
  });

  it("2. Secondary fork windows (windowIndex >= 2) read /tmp/sand-window-tokens.d/<display> over :1337, dial :1339 with x-sand-display + x-sand-window-owner + peer token, reject mismatched tokens with 403, and push env updates via :1339", async (t) => {
    const mockWorker = await startMockRemoteWorkerPair({
      workerId: "worker-fork-router",
      execToken: "fork-exec-token",
      execPeerToken: "fork-peer-token-99",
      seedFiles: {
        // Pre-bind display `:3` remotely (simulating an already-running secondary window)
        "/tmp/sand-window-tokens.d/3": "prebound-owner-display-3\n",
      },
    });
    t.after(async () => {
      await mockWorker.close();
    });

    const ctx = createDetachedSandContext("m3-t1-test-2");
    const box = new RemoteWorkerSandBox(mockWorker.worker);
    t.after(async () => {
      await box.dispose();
    });

    // 2a. Primary window (`windowIndex = 1`) uses `:1337`, never `:1339`
    const win1 = await box.ensureWindow(ctx, "agent-w", 1);
    assert.equal(win1.windowIndex, 1);
    assert.equal(win1.vncUrl, "http://127.0.0.1:26080/vnc.html");
    assert.equal(
      mockWorker.requests.some((r) => r.surface === "router-1339"),
      false,
      "Primary windowIndex=1 must not dial :1339",
    );

    // 2b. Direct HTTP probe to Mock `:1339` verifies strict 401/403 header enforcement
    const routerUrl = `${mockWorker.worker.windowRouterBaseUrl}/agent.v1.ControlService/Ping`;

    // Missing peer token -> 401
    const noPeerRes = await fetch(routerUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer fork-exec-token",
        "Content-Type": "application/proto",
        [SAND_BOX_DISPLAY_HEADER]: "3",
        [SAND_BOX_WINDOW_OWNER_HEADER]: "prebound-owner-display-3",
      },
    });
    assert.equal(noPeerRes.status, 401);

    // Wrong owner token on display >= 2 -> 403 owner-token mismatch
    const wrongOwnerRes = await fetch(routerUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer fork-exec-token",
        "Content-Type": "application/proto",
        [EXEC_PEER_TOKEN_HEADER]: "fork-peer-token-99",
        [SAND_BOX_DISPLAY_HEADER]: "3",
        [SAND_BOX_WINDOW_OWNER_HEADER]: "wrong-owner-token",
      },
    });
    assert.equal(wrongOwnerRes.status, 403);
    const wrongOwnerJson = (await wrongOwnerRes.json()) as { message: string };
    assert.match(wrongOwnerJson.message, /display :3 owner-token mismatch/);

    // Missing owner token on display >= 2 -> 403
    const missingOwnerRes = await fetch(routerUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer fork-exec-token",
        "Content-Type": "application/proto",
        [EXEC_PEER_TOKEN_HEADER]: "fork-peer-token-99",
        [SAND_BOX_DISPLAY_HEADER]: "3",
      },
    });
    assert.equal(missingOwnerRes.status, 403);

    // 2c. `ensureWindow` for `windowIndex = 2` with explicit `ownerToken` starts fork on `:1337`,
    //     caches `2 -> "owner-token-win-2"`, and connects to `:1339` with all 4 auth/window headers
    const win2 = await box.ensureWindow(ctx, "agent-w", 2, {
      ownerToken: "owner-token-win-2",
      newSeat: true,
    } as any);
    assert.equal(win2.windowIndex, 2);
    assert.equal(
      win2.vncUrl,
      "http://127.0.0.1:26081/vnc.html?path=websockify%3Ftoken%3D2",
    );
    assert.equal(box.getCachedForkWindowOwnerToken(2), "owner-token-win-2");

    // Execute a shell command through `win2.computerUse` and verify it routes through `:1339`
    const forkShell = (win2.computerUse as any).get(portedCore.shellExecutorResource);
    const forkShellRes = await forkShell.execute(ctx, {
      command: "echo fork-2-ok",
      workingDirectory: "/workspace",
      toolCallId: "tc-fork-2",
      timeout: 5_000,
      skipApproval: true,
      parsingResult: {
        parsingFailed: false,
        executableCommands: [{ name: "echo", args: [], fullText: "echo fork-2-ok" }],
        hasRedirects: false,
        hasCommandSubstitution: false,
      },
    });
    assert.equal(forkShellRes.result.case, "success");
    assert.match(forkShellRes.result.value.stdout, /display-2/);

    const win2RouterReqs = mockWorker.requests.filter(
      (r) => r.surface === "router-1339" && r.statusCode === 200 && r.sandDisplay === "2",
    );
    assert.ok(win2RouterReqs.length >= 2);
    for (const r of win2RouterReqs) {
      assert.equal(r.authorization, "Bearer fork-exec-token");
      assert.equal(r.peerToken, "fork-peer-token-99");
      assert.equal(r.sandDisplay, "2");
      assert.equal(r.sandWindowOwner, "owner-token-win-2");
    }

    // 2d. `ensureWindow` for `windowIndex = 3` WITHOUT explicit `opts.ownerToken` reads
    //     `/tmp/sand-window-tokens.d/3` over `:1337` and attaches `prebound-owner-display-3` on `:1339`
    const win3 = await box.ensureWindow(ctx, "agent-w3", 3);
    assert.equal(win3.windowIndex, 3);
    assert.equal(box.getCachedForkWindowOwnerToken(3), "prebound-owner-display-3");

    // 2e. `listBoundForkWindows()` lists remote `/tmp/sand-window-tokens.d/*` via `:1337` `lsExecutorResource`
    const boundDisplays = await box.listBoundForkWindows();
    assert.deepEqual(boundDisplays, [2, 3]);
    assert.equal(box.getCachedForkWindowOwnerToken(2), "owner-token-win-2");
    assert.equal(box.getCachedForkWindowOwnerToken(3), "prebound-owner-display-3");

    // 2f. `applyEnvironment` pushes to `:1337` primary AND pushes to live fork windows `:2` & `:3` via `:1339`
    await box.applyEnvironment(ctx, {
      env: { OGBS_REMOTE_ENV: "synced-over-1339", WORKER_MODE: "multi-display" },
      replace: false,
    });
    assert.equal(mockWorker.primaryEnvUpdates.length, 1);
    assert.equal(mockWorker.primaryEnvUpdates[0]!.env.OGBS_REMOTE_ENV, "synced-over-1339");
    assert.equal(mockWorker.forkEnvUpdates.get(2)?.[0]?.env.OGBS_REMOTE_ENV, "synced-over-1339");
    assert.equal(mockWorker.forkEnvUpdates.get(3)?.[0]?.env.OGBS_REMOTE_ENV, "synced-over-1339");

    // 2g. `releaseWindow` removes remote token and updates `listBoundForkWindows()`
    await box.releaseWindow(ctx, "agent-w", 2, { ownerToken: "owner-token-win-2" });
    assert.equal(box.getCachedForkWindowOwnerToken(2), undefined);
    assert.deepEqual(await box.listBoundForkWindows(), [3]);
  });

  it("3. 520daed browser driver idempotent bootstrap works end-to-end with SandBrowserDriver, and RoutingWorkerSandBox + HostBox + ForeverBoxService strictly isolate tenants across workers", async (t) => {
    const workerA = await startMockRemoteWorkerPair({
      workerId: "worker-alpha",
      execToken: "tok-alpha",
      execPeerToken: "peer-alpha",
    });
    const workerB = await startMockRemoteWorkerPair({
      workerId: "worker-beta",
      execToken: "tok-beta",
      execPeerToken: "peer-beta",
    });
    t.after(async () => {
      await Promise.all([workerA.close(), workerB.close()]);
    });

    const ctx = createDetachedSandContext("m3-t1-test-3");

    // 3a. Multi-tenant `WorkerPoolRegistry` (`exclusive-per-user`) + `createOpenForeverBoxService`
    const cfg = loadOpenGrokBotConfig({
      DATA_DIR: path.join(tmpRoot, "pool-3"),
      JWT_SECRET: "m3-t1-test-3-jwt-secret",
    });
    const pool = new WorkerPoolRegistry(cfg, {
      inMemory: true,
      isolationMode: "exclusive-per-user",
      workers: [workerA.worker, workerB.worker],
    });
    t.after(() => pool.close());

    pool.bindAgentToUser("agent-tenant-1", 101);
    pool.bindAgentToUser("agent-tenant-2", 202);

    const foreverBox = createOpenForeverBoxService(pool);
    t.after(async () => {
      await foreverBox.dispose();
    });

    // Verify `diskPressureReminder` & `forever-box` extension contract surface
    assert.equal(foreverBox.diskPressureLevel, null);
    assert.equal(foreverBox.diskPressureReminder.claim({ agentId: "agent-tenant-1", claimId: "c1" }), null);
    foreverBox.diskPressureReminder.commit({ agentId: "agent-tenant-1", claimId: "c1" });
    foreverBox.diskPressureReminder.release({ agentId: "agent-tenant-1", claimId: "c1" });
    assert.equal(await foreverBox.routingSandBox.isAvailable(), true);
    assert.equal((foreverBox.box as any).listBoxes().length, 2);
    assert.equal((foreverBox.box as any).maxWindows(), 100);

    // Ensure both tenants in parallel; verify Tenant 1 -> worker-alpha and Tenant 2 -> worker-beta
    const [status1, status2] = await Promise.all([
      foreverBox.ensure({ id: "agent-tenant-1" }),
      foreverBox.ensure("agent-tenant-2"),
    ]);
    assert.equal(status1.state, "running");
    assert.equal(status2.state, "running");
    assert.equal(
      foreverBox.routingSandBox.resolveWorkerForAgent("agent-tenant-1")?.workerId,
      "worker-alpha",
    );
    assert.equal(
      foreverBox.routingSandBox.resolveWorkerForAgent("agent-tenant-2")?.workerId,
      "worker-beta",
    );
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-tenant-1"), 2);
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-tenant-2"), 2);

    // Verify `.map()` compatibility on `getAssignedWindowIndexes()` (required by `playwrightBoxMcpServers`)
    const assignedIndexes = (foreverBox.box as any).getAssignedWindowIndexes() as number[];
    assert.equal(Array.isArray(assignedIndexes), true);
    assert.deepEqual(assignedIndexes.map((x) => x), [2]);

    // Upload different files with identical boxPath for Tenant 1 & Tenant 2 -> zero cross-worker bleed
    await foreverBox.box.uploadFile(
      ctx,
      "agent-tenant-1",
      "/workspace/tenant-secret.txt",
      Buffer.from("TENANT_1_ONLY_ALPHA", "utf8"),
    );
    await foreverBox.box.uploadFile(
      ctx,
      "agent-tenant-2",
      "/workspace/tenant-secret.txt",
      Buffer.from("TENANT_2_ONLY_BETA", "utf8"),
    );

    assert.equal(
      (await foreverBox.box.downloadFile(ctx, "agent-tenant-1", "/workspace/tenant-secret.txt")).toString("utf8"),
      "TENANT_1_ONLY_ALPHA",
    );
    assert.equal(
      (await foreverBox.box.downloadFile(ctx, "agent-tenant-2", "/workspace/tenant-secret.txt")).toString("utf8"),
      "TENANT_2_ONLY_BETA",
    );
    assert.equal(
      workerA.readVirtualFile("/workspace/tenant-secret.txt")?.toString("utf8"),
      "TENANT_1_ONLY_ALPHA",
    );
    assert.equal(
      workerB.readVirtualFile("/workspace/tenant-secret.txt")?.toString("utf8"),
      "TENANT_2_ONLY_BETA",
    );

    // Unbound Tenant 3 when all 2 exclusive workers are leased fails closed with `WorkerAccessError` (503)
    pool.bindAgentToUser("agent-tenant-3", 303);
    await assert.rejects(
      () => foreverBox.box.ensureReady(ctx, "agent-tenant-3"),
      (err: unknown) => err instanceof WorkerAccessError && err.code === "NO_WORKER_AVAILABLE",
    );

    // 3b. Verify `520daed` browser driver bootstrap idempotency & real `SandBrowserDriver` execution!
    assert.equal(workerA.bootstrapExecCount, 1, "Initial ensureReady must bootstrap driver once");
    assert.equal(workerA.existsVirtualFile(E4C9FC7_BROWSER_DRIVER_BOX_PATH), true);
    assert.equal(workerA.existsVirtualFile(MOCK_520DAED_DRIVER_BOX_PATH), true);

    // Repeated concurrent `ensureReady` calls must NOT re-execute the bootstrap command
    const alphaRemoteBox = foreverBox.routingSandBox.remoteBoxForAgent("agent-tenant-1");
    await Promise.all([
      alphaRemoteBox.ensureReady(ctx, "agent-tenant-1"),
      alphaRemoteBox.ensureReady(ctx, "agent-tenant-1"),
    ]);
    assert.equal(workerA.bootstrapExecCount, 1, "Browser driver bootstrap must be strictly idempotent");

    // Drive real `portedCore.SandBrowserDriver` against `foreverBox.box` (`HostBox -> RoutingWorkerSandBox`):
    // `SandBrowserDriver.ensureUploaded` uploads `STRIPPED_SAND_BROWSER_DRIVER_PLACEHOLDER` to
    // `E4C9FC7_BROWSER_DRIVER_BOX_PATH` — `RemoteWorkerSandBox.uploadFile` must preserve the real
    // bootstrapped `520daed` driver rather than overwriting it with the stripped comment!
    const tenant1Conn = await foreverBox.box.ensureReady(ctx, "agent-tenant-1");
    const browserDriver = new portedCore.SandBrowserDriver({
      agentBox: foreverBox.box,
      getBoxId: () => "agent-tenant-1",
      getWindowIndex: async () =>
        foreverBox.routingSandBox.getAgentWindowIndex("agent-tenant-1") ?? 2,
      getDefaultViewId: () => "default",
      resourceAccessor: tenant1Conn.remoteAccessor,
      harness: "temporal",
    });

    const navOutcome = await browserDriver.call(
      ctx,
      "navigate",
      { url: "https://docs.opengrokbot.internal/m3-t1" },
      {
        signal: new AbortController().signal,
        toolCallId: "browser-nav-1",
        screenshot: true,
      },
    );
    assert.equal(navOutcome.ok, true);
    assert.equal(navOutcome.url, "https://docs.opengrokbot.internal/m3-t1");
    assert.match(String(navOutcome.title), /Worker worker-alpha Chromium :2/);
    assert.ok(Buffer.isBuffer(navOutcome.screenshot) || navOutcome.screenshot instanceof Uint8Array);
    assert.deepEqual(Buffer.from(navOutcome.screenshot), TINY_1X1_PNG_BYTES);
    assert.equal(
      workerA.readVirtualFile(E4C9FC7_BROWSER_DRIVER_BOX_PATH)?.toString("utf8"),
      MOCK_520DAED_DRIVER_SOURCE_ESM,
      "Stripped placeholder upload from SandBrowserDriver must never overwrite bootstrapped 520daed driver",
    );

    // Verify `ForeverBoxService.captureScreenshot` & `releaseAgent`
    const capturedShot = await foreverBox.captureScreenshot("agent-tenant-1");
    assert.ok(capturedShot);
    await foreverBox.releaseAgent("agent-tenant-1");
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-tenant-1"), undefined);
  });

  it("4. Full-stack bootOpenGrokBotService + createOpenForeverBoxExtension runs a real :1337/:1339 Shell tool turn and renders in unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb (108..134)", async (t) => {
    const ADMIN_PASSWORD = "m3-t1-desktop-password";
    const e2eTmp = path.join(tmpRoot, "e2e-desktop");
    fs.mkdirSync(e2eTmp, { recursive: true });

    const mockWorker = await startMockRemoteWorkerPair({
      workerId: "sand-worker-prod-01",
      execToken: "exec-prod-01",
      execPeerToken: "peer-prod-520daed-01",
      seedFiles: {
        "/workspace/worker-node-info.txt":
          "NODE=sand-worker-prod-01 | TRANSPORT=:1337+:1339 | PEER_AUTH=x-exec-daemon-peer-token:verified | SHARED_DISK=none",
      },
    });
    const mockOpenAI = await startLocalMockOpenAIServer();

    let service: RunningOpenGrokBotService | undefined;
    let pool: WorkerPoolRegistry | undefined;

    t.after(async () => {
      await service?.shutdown();
      pool?.close();
      await mockOpenAI.close();
      await mockWorker.close();
    });

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(e2eTmp, "service-data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockOpenAI.baseUrl,
      OPENAI_API_KEY: "sk-m3-t1-e2e",
      OPENAI_MODEL: "gpt-4.1",
    });

    pool = new WorkerPoolRegistry(cfg, {
      workers: [mockWorker.worker],
      defaultAgentUserId: 1,
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: { heartbeatIntervalMs: 350 },
      hostOptions: {
        transcriptPublishDebounceMs: 12,
        foreverBoxExtension: createOpenForeverBoxExtension(pool, {
          fallbackUserId: 1,
        }),
      },
    });

    const baseUrl = service.listenUrl;
    const token = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);

    // Seed >= 6 conversations before running our showcase turn so Grok Bot 1.17.0 renders
    // the full vertical sidebar conversation list with `uiAgentId` at row 0 (`y = 90`)!
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      token,
    );
    for (const companionName of [
      "Worker Pool Lease RBAC",
      "Peer Token (:1337) Audit",
      "Fork Router (:1339) Seats",
      "Browser Driver 520daed",
      "Cross-Host File Download",
    ]) {
      const auxRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: companionName },
        token,
      );
      assert.equal(auxRes.status, 200);
    }

    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Remote Sandbox (:1337/:1339)" },
      token,
    );
    assert.equal(createRes.status, 200);
    const uiAgentId = String(createRes.data.agent.agentId || createRes.data.agent.id);
    pool.bindAgentToUser(uiAgentId, 1);

    // Configure 3-step real tool-calling agent turn:
    // Step 1 -> LLM invokes `Shell` (`cat /workspace/worker-node-info.txt`)
    // Step 2 -> Verify `role: "tool"` carries live output from Mock `:1339` fork window `:2`, then invoke `SendMessage`
    // Step 3 -> `finish_reason: "stop"`
    let observedToolStdout = "";
    let stepIndex = 0;
    mockOpenAI.setAgentTurnHandler((captured, _req, res) => {
      stepIndex += 1;
      const toolNames = (captured.body.tools ?? []).map((tool) => tool.function.name);
      const sendToolName = toolNames.includes("SendMessage") ? "SendMessage" : "SendToUser";

      if (stepIndex === 1) {
        assert.ok(toolNames.includes("Shell"), "SandAgentRunner must advertise Shell tool");
        assert.ok(
          toolNames.includes("SendMessage") || toolNames.includes("SendToUser"),
          `SandAgentRunner must advertise SendMessage/SendToUser tool, got: ${toolNames.join(",")}`,
        );
        writeToolCallSse(res, "call-m3-shell-1", "Shell", {
          command: "cat /workspace/worker-node-info.txt",
        });
        return;
      }

      if (stepIndex === 2) {
        const toolMsgs = (captured.body.messages ?? []).filter((m) => m.role === "tool");
        const matching = toolMsgs.find(
          (m) => m.role === "tool" && m.content.includes("sand-worker-prod-01"),
        );
        observedToolStdout = matching && matching.role === "tool" ? matching.content : "";
        writeToolCallSse(res, "call-m3-send-1", sendToolName, {
          type: "text",
          content:
            "Verified remote `520daed` sandbox worker **`sand-worker-prod-01`** over ConnectRPC!\n\n" +
            "- **Primary `:1337` (`exec-daemon`):** `Authorization: Bearer` + `x-exec-daemon-peer-token` verified; browser driver bootstrapped idempotently.\n" +
            "- **Fork Router `:1339` (`sand-window-router`):** Bound display `:2` via `/tmp/sand-window-tokens.d/2` with `x-sand-display: 2` + `x-sand-window-owner`.\n" +
            "- **Remote Shell Output:** `NODE=sand-worker-prod-01 | TRANSPORT=:1337+:1339 | PEER_AUTH=verified | SHARED_DISK=none`",
        });
        return;
      }

      writeStopSse(res, "Remote sandbox verification complete.");
    });

    const sendNonce = `m3-t1-nonce-${Date.now()}`;
    const sendRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: sendNonce,
        text: "Run a remote Shell check on sand-worker-prod-01 (/workspace/worker-node-info.txt) via :1337/:1339 and report the result.",
        clientNonce: sendNonce,
      },
      token,
    );
    assert.equal(sendRes.status, 200);

    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: uiAgentId, limit: 15 },
          token,
        );
        return (list.data.entries ?? []).some((e: any) => {
          const b = decodeBase64JsonBody(e.body);
          return (
            b.kind === "send-message" &&
            b.streaming === false &&
            String((b.message as any)?.content ?? "").includes("sand-worker-prod-01")
          );
        });
      },
      12_000,
      40,
      "M3-T1 remote Shell + SendMessage turn settled",
    );

    assert.equal(mockOpenAI.handlerErrors.length, 0);
    assert.match(observedToolStdout, /sand-worker-prod-01/);
    assert.match(observedToolStdout, /PEER_AUTH=x-exec-daemon-peer-token:verified/);

    // Confirm the `Shell` tool call executed over Mock `:1339` fork window `:2` with all 4 auth/window headers!
    const forkShellReqs = mockWorker.requests.filter(
      (r) =>
        r.surface === "router-1339" &&
        r.statusCode === 200 &&
        r.execCase === 14 &&
        r.shellCommand?.includes("/workspace/worker-node-info.txt"),
    );
    assert.equal(forkShellReqs.length, 1);
    assert.equal(forkShellReqs[0]!.authorization, "Bearer exec-prod-01");
    assert.equal(forkShellReqs[0]!.peerToken, "peer-prod-520daed-01");
    assert.equal(forkShellReqs[0]!.sandDisplay, "2");
    assert.ok(forkShellReqs[0]!.sandWindowOwner && forkShellReqs[0]!.sandWindowOwner.length >= 8);

    // Verify exact vertical sidebar order (sorted by updatedAtMs descending -> uiAgentId is row 0)
    const rosterCheck = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      token,
    );
    assert.equal(rosterCheck.status, 200);
    const sortedIds = [...(rosterCheck.data.agents ?? [])]
      .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
      .map((a: any) => String(a.agentId || a.id));
    assert.ok(sortedIds.length >= 6, `Expected >= 6 conversations, got ${sortedIds.length}`);
    assert.equal(sortedIds.indexOf(uiAgentId), 0, "Remote Sandbox (:1337/:1339) must sit at sidebar row 0");

    // Set as default main Bot WITHOUT setting pinnedAgents (keeps standard vertical conversation list & 1:1 single large colorful Bot avatar!)
    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: uiAgentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

    // Launch unmodified Grok Bot 1.17.0 desktop client strictly within M3-T1 display range `108..134`
    const displayNum = findFreeDisplay(108, 134);
    assert.ok(
      displayNum >= 108 && displayNum <= 134,
      `Display :${displayNum} must stay strictly within M3-T1 allocated range 108..134`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m3t1-${displayNum}-`);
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
        60,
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

      await sleep(1600);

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

      // Focus main window and select the top sidebar conversation ("Remote Sandbox (:1337/:1339)")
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
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", "110", "90", "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(2200);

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
        stat.size > 40 * 1024,
        `Real Grok Bot 1.17.0 screenshot PNG must exceed 40KB (actual=${stat.size} bytes)`,
      );

      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Grok Bot 1.17.0 hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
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
