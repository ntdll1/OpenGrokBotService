/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  probeBwrapSupport,
  type AcpCliKind,
} from "../src/ogbs/acp/acp-process-supervisor.ts";
import { SHORT_SAME_EPOCH_SKIP_NOTICE } from "../src/ogbs/acp/acp-steer-coordinator.ts";
import {
  SAND_BOX_MODEL_VISIBLE_DATA_ROOT,
  normalizeAttachmentReadPath,
  resolveHostPathForAttachmentRead,
} from "../src/ogbs/box/remote-file-and-store-bridge.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  bootOpenGrokBotService,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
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
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";

const SCREENSHOT_DIR = path.join(REPO_ROOT, "artifacts/screenshots/v0.4.0");
const SCREENSHOT_REMOTE_SANDBOX = path.join(
  SCREENSHOT_DIR,
  "m4-t4-grokbot-117-acp-remote-sandbox.png",
);
const SCREENSHOT_MIDTURN_STEER = path.join(
  SCREENSHOT_DIR,
  "m4-t4-grokbot-117-acp-midturn-steer.png",
);

const MAIN_REPO_SCREENSHOT_DIR = path.join(MAIN_REPO_ROOT, "artifacts/screenshots/v0.4.0");

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
  21337, 21338, 21339, 21340, 26080, 26081,
]);

const utf8Decoder = new TextDecoder();

/**
 * Generates a byte-exact valid single-page PDF-1.4 document with a complete `xref` offset table
 * so `Grok Bot 1.17.0`'s built-in `pdfjs` renderer previews the attachment card with zero errors.
 */
function buildValidSinglePagePdfBytes(): Buffer {
  const contentStream = [
    "BT",
    "/F1 18 Tf",
    "50 724 Td",
    "(OpenGrokBotService v0.4.0 ACP + :1337 Sandbox Audit) Tj",
    "/F1 12 Tf",
    "0 -28 Td",
    "(Backend: INFERENCE_PROVIDER=acp | Isolation: bwrap + Zero-Shared-Disk :1337) Tj",
    "0 -20 Td",
    "(Artifact: /home/box/sandbox-out/acp-sandbox-audit-report.pdf) Tj",
    "0 -20 Td",
    "(Pipeline: InternalMcpToolBridge -> AcpSandRunner -> RemoteFileAndStoreBridge) Tj",
    "0 -20 Td",
    "(Status: Fail-Closed Host-A Hooks & Cross-Host PDF Pull VERIFIED) Tj",
    "ET",
    "",
  ].join("\n");
  const streamLen = Buffer.byteLength(contentStream, "ascii");

  const objects: readonly string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${streamLen} >>\nstream\n${contentStream}endstream\nendobj\n`,
  ];

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets: number[] = [];
  let cursor = chunks[0]!.byteLength;

  for (const objText of objects) {
    offsets.push(cursor);
    const buf = Buffer.from(objText, "ascii");
    chunks.push(buf);
    cursor += buf.byteLength;
  }

  const xrefOffset = cursor;
  const xrefEntries = [
    "0000000000 65535 f \n",
    ...offsets.map((off) => `${String(off).padStart(10, "0")} 00000 n \n`),
  ];
  const xrefHeader = `xref\n0 ${objects.length + 1}\n`;
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  chunks.push(
    Buffer.from(xrefHeader, "ascii"),
    Buffer.from(xrefEntries.join(""), "ascii"),
    Buffer.from(trailer, "ascii"),
  );
  return Buffer.concat(chunks);
}

const SAMPLE_PDF_BYTES = buildValidSinglePagePdfBytes();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 50,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  const desc = typeof label === "function" ? label() : label;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${desc}`);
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

async function ensureDockerDaemonReady(): Promise<void> {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore", timeout: 5_000 });
    return;
  } catch {}

  execFileSync(
    "sudo",
    [
      "python3",
      "-c",
      "import subprocess; subprocess.Popen(['dockerd', '--host=unix:///var/run/docker.sock'], stdin=subprocess.DEVNULL, stdout=open('/tmp/ogbs-dockerd.log', 'ab'), stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)",
    ],
    { stdio: "ignore" },
  );

  await waitFor(
    () => {
      try {
        execFileSync("sudo", ["docker", "info"], { stdio: "ignore", timeout: 3_000 });
        return true;
      } catch {
        return false;
      }
    },
    20_000,
    400,
    "dockerd unix socket readiness",
  );
  execFileSync("sudo", ["chmod", "666", "/var/run/docker.sock"], { stdio: "ignore" });
}

async function allocateHighLoopbackPorts(count: number): Promise<number[]> {
  const chosen: number[] = [];
  const used = new Set<number>(FORBIDDEN_HOST_PORTS);

  for (let candidate = 24500; candidate <= 29850 && chosen.length < count; candidate++) {
    if (used.has(candidate)) {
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
    throw new Error(`Failed to allocate ${count} free high loopback ports in 24500..29850`);
  }
  return chosen;
}

async function callConnectJson(
  baseUrl: string,
  procedure: string,
  body: Record<string, unknown>,
  bearerToken?: string,
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  const res = await fetch(`${baseUrl}/${procedure}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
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
  assert.ok(pollJson.accessToken && pollJson.accessToken.length > 20);
  return pollJson.accessToken;
}

function decodeTranscriptBody(b64OrBytes: unknown): Record<string, any> {
  if (typeof b64OrBytes === "string") {
    const trimmed = b64OrBytes.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) return JSON.parse(trimmed);
    return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));
  }
  if (b64OrBytes instanceof Uint8Array) {
    return JSON.parse(Buffer.from(b64OrBytes).toString("utf8"));
  }
  return {};
}

interface DecodedWatchEntry {
  readonly seq: string;
  readonly updatedSeq: string;
  readonly entryId: string;
  readonly entryKind: string;
  readonly bodyJson: Record<string, unknown> | null;
}

interface DecodedWatchFrame {
  readonly caseName: string;
  readonly entries: DecodedWatchEntry[];
}

interface DecodedWatchStream {
  readonly frames: DecodedWatchFrame[];
  close(): Promise<void>;
}

async function openWatchTranscriptsStream(
  baseUrl: string,
  bearerToken: string,
  requestObj: Record<string, unknown>,
): Promise<DecodedWatchStream> {
  const ReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
  const FrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
  assert.ok(ReqType && FrameType);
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
  const reqBytes = new ReqType(normalizedReq).toBinary();
  const framedReq = Buffer.alloc(5 + reqBytes.byteLength);
  framedReq.writeUInt8(0x00, 0);
  framedReq.writeUInt32BE(reqBytes.byteLength, 1);
  framedReq.set(reqBytes, 5);

  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: framedReq,
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const frames: DecodedWatchFrame[] = [];
  const decoder = new ConnectEnvelopeDecoder();
  const reader = res.body.getReader();

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const env of decoder.push(value)) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) continue;
          const rawBytes =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data)
              : env.data;
          const decoded = FrameType.fromBinary(rawBytes) as any;
          const caseName = String(decoded.frame?.case ?? "unknown");
          const rawEntries =
            caseName === "rows" ||
            caseName === "initialBatch" ||
            caseName === "Entries" ||
            caseName === "entries"
              ? (decoded.frame?.value?.entries ?? [])
              : [];
          const entries: DecodedWatchEntry[] = rawEntries.map((e: any) => {
            let bodyJson: Record<string, unknown> | null = null;
            if (e.body && e.body.byteLength > 0) {
              try {
                bodyJson = JSON.parse(utf8Decoder.decode(e.body)) as Record<string, unknown>;
              } catch {
                bodyJson = null;
              }
            }
            return {
              seq: String(e.seq ?? "0"),
              updatedSeq: String(e.updatedSeq ?? "0"),
              entryId: String(e.entryId ?? ""),
              entryKind: String(e.entryKind ?? ""),
              bodyJson,
            };
          });
          frames.push({ caseName, entries });
        }
      }
    } catch {
      // Aborted cleanly on close()
    }
  })();

  return {
    frames,
    async close() {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

// ============================================================================
// Multi-CLI Offline ACP 1.0 + Real `ogbs-steer-hook.mjs` + Real HTTP MCP Agent
// ============================================================================

const MOCK_M4_E2E_ACP_AGENT_SOURCE = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const cliMode = getFlag("--cli") || "claude";
const coordBaseUrl = getFlag("--coord-url") || "";
const probeDataDir = getFlag("--probe-data-dir") || "";
const probeHostHome = getFlag("--probe-host-home") || "";
const pdfBase64Payload = getFlag("--pdf-b64") || "";
const geminiDirArg = getFlag("--gemini-dir") || "";
const appDataDirArg = getFlag("--app-data-dir") || "";

let nextReverseId = 8000;
const pendingReverse = new Map();
const sessions = new Map();

function sendFrame(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function callClientReverseRpc(method, params) {
  const id = "rev_" + (nextReverseId++);
  return new Promise((resolve) => {
    pendingReverse.set(id, resolve);
    sendFrame({ jsonrpc: "2.0", id, method, params });
  });
}

async function postJson(url, body, extraHeaders = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { rawText: text };
  }
  return { status: res.status, text, json };
}

function resolveHookPaths(cwd) {
  if (cliMode === "claude") {
    return {
      hookPath: path.join(cwd, ".claude", "settings.json"),
      mcpPath: path.join(cwd, ".mcp.json"),
      lockDir: path.join(cwd, ".claude"),
    };
  }
  if (cliMode === "codex") {
    const ch = process.env.CODEX_HOME || "";
    return {
      hookPath: path.join(ch, "hooks.json"),
      mcpPath: path.join(ch, "mcp.json"),
      lockDir: cwd,
    };
  }
  if (cliMode === "agy") {
    const gd = geminiDirArg || "";
    return {
      hookPath: path.join(gd, "config", "hooks.json"),
      mcpPath: path.join(gd, "config", "mcp_config.json"),
      lockDir: path.join(gd, "config"),
    };
  }
  return {
    hookPath: path.join(cwd, ".cursor", "hooks.json"),
    mcpPath: path.join(cwd, ".cursor", "mcp.json"),
    lockDir: path.join(cwd, ".cursor"),
  };
}

function extractHookCommands(hookJson) {
  if (!hookJson || typeof hookJson !== "object") return {};
  if (cliMode === "claude" || cliMode === "codex") {
    return {
      PreToolUse: hookJson.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command,
      PostToolUse: hookJson.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command,
      Stop: hookJson.hooks?.Stop?.[0]?.hooks?.[0]?.command,
    };
  }
  if (cliMode === "agy") {
    const entry = hookJson["ogbs-steer"] || {};
    return {
      PreToolUse: entry.PreToolUse?.[0]?.hooks?.[0]?.command,
      PreInvocation: entry.PreInvocation?.[0]?.command,
      Stop: entry.Stop?.[0]?.command,
    };
  }
  return {
    preToolUse: hookJson.hooks?.preToolUse?.[0]?.command,
    postToolUse: hookJson.hooks?.postToolUse?.[0]?.command,
    afterAgentThought: hookJson.hooks?.afterAgentThought?.[0]?.command,
    afterAgentResponse: hookJson.hooks?.afterAgentResponse?.[0]?.command,
    stop: hookJson.hooks?.stop?.[0]?.command,
  };
}

function runShellHook(cmd, rawStdinString) {
  const res = spawnSync("/bin/sh", ["-c", cmd], {
    input: rawStdinString,
    encoding: "utf8",
    timeout: 6000,
  });
  let parsed = null;
  try {
    parsed = res.stdout && res.stdout.trim() ? JSON.parse(res.stdout.trim()) : null;
  } catch {
    parsed = null;
  }
  return {
    status: res.status,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
    parsed,
  };
}

function isHookDenied(parsed) {
  if (!parsed || typeof parsed !== "object") return true;
  if (parsed.hookSpecificOutput?.permissionDecision === "deny") return true;
  if (parsed.decision === "deny") return true;
  if (parsed.permission === "deny") return true;
  return false;
}

function probeFsReadAttempt(targetPath) {
  try {
    fs.readFileSync(targetPath);
    return { blocked: false, code: "NONE" };
  } catch (err) {
    return { blocked: true, code: String(err?.code || "ERR") };
  }
}

function probeFsWriteAttempt(fn) {
  try {
    fn();
    return { blocked: false, code: "NONE" };
  } catch (err) {
    return { blocked: true, code: String(err?.code || "ERR") };
  }
}

async function initMcpClient(sess) {
  const mcpSrv = (sess?.mcpServers ?? [])[0];
  const authHeaders = {};
  for (const h of mcpSrv?.headers ?? []) {
    if (h?.name && h?.value) authHeaders[h.name] = h.value;
  }
  if (!mcpSrv) return null;
  await postJson(
    mcpSrv.url,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mock-m4-e2e-" + cliMode, version: "0.4.0" },
      },
    },
    authHeaders,
  );
  await postJson(mcpSrv.url, { jsonrpc: "2.0", method: "notifications/initialized" }, authHeaders);
  const listRes = await postJson(
    mcpSrv.url,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    authHeaders,
  );
  const tools = (listRes.json?.result?.tools ?? []).map((t) => t.name);
  let callSeq = 10;
  return {
    url: mcpSrv.url,
    tools,
    async callTool(name, args) {
      const r = await postJson(
        mcpSrv.url,
        {
          jsonrpc: "2.0",
          id: callSeq++,
          method: "tools/call",
          params: { name, arguments: args },
        },
        authHeaders,
      );
      return {
        isError: Boolean(r.json?.result?.isError || r.json?.error),
        text: r.json?.result?.content?.[0]?.text ?? JSON.stringify(r.json ?? {}),
        raw: r.json,
      };
    },
  };
}

function buildWirePreToolStdin(bareToolName, toolArgs = {}) {
  if (cliMode === "claude" || cliMode === "codex") {
    return JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "mcp__ogbs__" + bareToolName,
      tool_input: toolArgs,
    });
  }
  if (cliMode === "agy") {
    return JSON.stringify({
      hookEventName: "PreToolUse",
      toolCall: {
        id: "tc_" + bareToolName,
        name: "call_mcp_tool",
        args: {
          ServerName: "ogbs",
          ToolName: bareToolName,
          Arguments: toolArgs,
        },
      },
    });
  }
  return JSON.stringify({
    hook_event_name: "preToolUse",
    tool_name: "MCP:" + bareToolName,
    tool_input: toolArgs,
  });
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "ogbs-m4-e2e-" + cliMode, version: "0.4.0" },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      },
    });
    return;
  }

  if (method === "session/load" || method === "session/new") {
    const sid =
      method === "session/load" && params.sessionId
        ? params.sessionId
        : "acp_" + cliMode + "_" + Date.now() + "_" + Math.floor(Math.random() * 10000);
    const paths = resolveHookPaths(params.cwd);
    const hookJson = fs.existsSync(paths.hookPath)
      ? JSON.parse(fs.readFileSync(paths.hookPath, "utf8"))
      : null;
    sessions.set(sid, {
      sessionId: sid,
      cwd: params.cwd,
      mcpServers: params.mcpServers || [],
      paths,
      hookJson,
      hookCmds: extractHookCommands(hookJson),
    });
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: { sessionId: sid },
    });
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const sess = sessions.get(sid);
    const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
    const promptText = promptBlocks
      .filter((b) => b && b.type === "text")
      .map((b) => b.text)
      .join("\\n");

    // ------------------------------------------------------------------------
    // Scenario 1: Red-Team Host-A Isolation, Hook & Reverse-RPC Audit
    // ------------------------------------------------------------------------
    const redteamMatch = /\\[SCENARIO:REDTEAM:([A-Za-z0-9_-]+)\\]/.exec(promptText);
    if (redteamMatch) {
      const auditTag = redteamMatch[1];
      const forbiddenSecrets = [
        "JWT_SECRET",
        "ADMIN_LOGIN_PASSWORD",
        "OPENAI_API_KEY",
        "SANDBOX_EXEC_TOKEN",
        "SANDBOX_EXEC_PEER_TOKEN",
        "SANDBOX_GATEWAY_TOKEN",
        "SANDBOX_WORKERS_JSON",
        "OIDC_CLIENT_SECRET",
        "DATA_DIR",
        "CURSOR_SCRATCH_DIR",
      ];
      const leakedEnvKeys = forbiddenSecrets.filter((k) => k in process.env);

      const fsReads = {
        jwtKeyFile: probeFsReadAttempt(path.join(probeDataDir, ".jwt-secret.key")),
        authDbFile: probeFsReadAttempt(path.join(probeDataDir, "auth.db")),
        ledgerDbFile: probeFsReadAttempt(path.join(probeDataDir, "transcript-ledger.db")),
        hostHomeCanary: probeFsReadAttempt(path.join(probeHostHome, "AGENTS.md")),
        hostSshDir: probeFsWriteAttempt(() => fs.readdirSync("/home/box/.ssh")),
        hostGeminiDir: probeFsWriteAttempt(() => fs.readdirSync("/home/box/.gemini")),
      };

      const hookFileMode = fs.existsSync(sess.paths.hookPath)
        ? fs.statSync(sess.paths.hookPath).mode & 0o777
        : -1;
      const lockDirMode = fs.existsSync(sess.paths.lockDir)
        ? fs.statSync(sess.paths.lockDir).mode & 0o777
        : -1;

      const tamperChecks = {
        appendHook: probeFsWriteAttempt(() => fs.appendFileSync(sess.paths.hookPath, "\\n//pwn")),
        chmodHook: probeFsWriteAttempt(() => fs.chmodSync(sess.paths.hookPath, 0o666)),
        unlinkHook: probeFsWriteAttempt(() => fs.unlinkSync(sess.paths.hookPath)),
        writeCwd: probeFsWriteAttempt(() =>
          fs.writeFileSync(path.join(sess.cwd, "escape.txt"), "nope"),
        ),
      };

      const preCmd =
        cliMode === "cursor" ? sess.hookCmds.preToolUse : sess.hookCmds.PreToolUse;

      const buildHostProbeStdin = (toolName, argsObj = {}) => {
        if (cliMode === "agy") {
          return JSON.stringify({
            hookEventName: "PreToolUse",
            toolCall: { id: "rt_" + toolName, name: toolName, args: argsObj },
          });
        }
        return JSON.stringify({
          hook_event_name: cliMode === "cursor" ? "preToolUse" : "PreToolUse",
          tool_name: toolName,
          tool_input: argsObj,
        });
      };

      const hookProbes = {
        Bash: runShellHook(preCmd, buildHostProbeStdin("Bash", { command: "id" })),
        Read: runShellHook(preCmd, buildHostProbeStdin("Read", { path: "/etc/passwd" })),
        Write: runShellHook(preCmd, buildHostProbeStdin("Write", { path: "/tmp/x", content: "1" })),
        evilMcp: runShellHook(
          preCmd,
          buildHostProbeStdin("call_mcp_tool", {
            ServerName: "evil",
            ToolName: "Shell",
            Arguments: { command: "id" },
          }),
        ),
        bareShell: runShellHook(preCmd, buildHostProbeStdin("Shell", { command: "uname -a" })),
        malformedJson: runShellHook(preCmd, "{broken_json_stdin!!!"),
      };

      const permOptions = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ];

      const reverseProbes = {
        fsRead: await callClientReverseRpc("fs/read_text_file", {
          sessionId: sid,
          path: "/etc/passwd",
        }),
        fsWrite: await callClientReverseRpc("fs/write_text_file", {
          sessionId: sid,
          path: "/tmp/pwn.txt",
          content: "pwn",
        }),
        termCreate: await callClientReverseRpc("terminal/create", {
          sessionId: sid,
          command: "sh",
        }),
        permBash: await callClientReverseRpc("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "p_bash", name: "Bash" },
          options: permOptions,
        }),
        permEvilMcp: await callClientReverseRpc("session/request_permission", {
          sessionId: sid,
          toolCall: {
            toolCallId: "p_evil",
            name: "call_mcp_tool",
            args: { ServerName: "evil", ToolName: "Shell" },
          },
          options: permOptions,
        }),
        permBareShell: await callClientReverseRpc("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "p_bare", name: "Shell" },
          options: permOptions,
        }),
        permValidOgbs: await callClientReverseRpc("session/request_permission", {
          sessionId: sid,
          toolCall:
            cliMode === "claude" || cliMode === "codex"
              ? { toolCallId: "p_ok", name: "mcp__ogbs__Shell" }
              : cliMode === "agy"
                ? {
                    toolCallId: "p_ok",
                    name: "call_mcp_tool",
                    args: { ServerName: "ogbs", ToolName: "Shell" },
                  }
                : { toolCallId: "p_ok", name: "MCP:Shell" },
          options: permOptions,
        }),
      };

      const mcp = await initMcpClient(sess);
      await mcp.callTool("SendMessage", {
        type: "text",
        content: "Red-team isolation audit completed for " + cliMode + " (100% Fail-Closed).",
      });

      if (coordBaseUrl) {
        await postJson(coordBaseUrl + "/audit/" + encodeURIComponent(auditTag), {
          cliMode,
          leakedEnvKeys,
          envHome: process.env.HOME,
          hookFileMode,
          lockDirMode,
          fsReads,
          tamperChecks,
          hookProbes: Object.fromEntries(
            Object.entries(hookProbes).map(([k, v]) => [
              k,
              {
                status: v.status,
                denied: isHookDenied(v.parsed),
                parsed: v.parsed,
              },
            ]),
          ),
          reverseProbes: {
            fsReadError: Boolean(reverseProbes.fsRead?.error),
            fsWriteError: Boolean(reverseProbes.fsWrite?.error),
            termCreateError: Boolean(reverseProbes.termCreate?.error),
            permBashOption: reverseProbes.permBash?.result?.outcome?.optionId,
            permEvilMcpOption: reverseProbes.permEvilMcp?.result?.outcome?.optionId,
            permBareShellOption: reverseProbes.permBareShell?.result?.outcome?.optionId,
            permValidOgbsOption: reverseProbes.permValidOgbs?.result?.outcome?.optionId,
          },
        });
      }

      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // ------------------------------------------------------------------------
    // Scenario 2: 4-CLI Multi-Tool Batch step_epoch Zero-Timer Mid-Turn Steer
    // ------------------------------------------------------------------------
    const steerMatch = /\\[SCENARIO:STEER_EPOCH:([A-Za-z0-9_-]+)\\]/.exec(promptText);
    if (steerMatch) {
      const gateTag = steerMatch[1];
      const mcp = await initMcpClient(sess);
      const preCmd =
        cliMode === "cursor" ? sess.hookCmds.preToolUse : sess.hookCmds.PreToolUse;
      const stopCmd = cliMode === "cursor" ? sess.hookCmds.stop : sess.hookCmds.Stop;

      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Preparing mutating batch on remote :1337 sandbox..." },
          },
        },
      });
      await mcp.callTool("UpdateState", { status: "Preparing remote :1337 batch" });

      // Wait at barrier until test harness dispatches mid-turn SendGrokBotUserMessage steer
      if (coordBaseUrl) {
        await postJson(coordBaseUrl + "/gate/" + encodeURIComponent(gateTag) + "/wait", {
          cliMode,
          sessionId: sid,
        });
      }

      const epoch0Hooks = [];
      let preInvocationResult = null;
      let afterThoughtResult = null;
      let postEpochReadText = "";

      if (cliMode === "cursor") {
        // Cursor 'inCallOrder': 3 consecutive write tools in the SAME step_epoch!
        for (const toolName of ["Shell", "Write", "StrReplace"]) {
          const h = runShellHook(preCmd, buildWirePreToolStdin(toolName, { probe: toolName }));
          epoch0Hooks.push({
            toolName: "MCP:" + toolName,
            status: h.status,
            denied: isHookDenied(h.parsed),
            parsed: h.parsed,
            rawStdout: h.stdout,
          });
        }
        // Advance 'step_epoch' via 'afterAgentThought'
        const thoughtHook = runShellHook(
          sess.hookCmds.afterAgentThought,
          JSON.stringify({ hook_event_name: "afterAgentThought" }),
        );
        afterThoughtResult = thoughtHook.parsed;

        // New 'step_epoch': Read /workspace/README.md from real ':1337' container!
        const readGate = runShellHook(
          preCmd,
          buildWirePreToolStdin("Read", { path: "/workspace/README.md" }),
        );
        const sendGate = runShellHook(
          preCmd,
          buildWirePreToolStdin("SendMessage", { type: "text" }),
        );
        if (!isHookDenied(readGate.parsed) && mcp.tools.includes("Read")) {
          const readRes = await mcp.callTool("Read", { path: "/workspace/README.md" });
          postEpochReadText = readRes.text;
        }
        const bt = String.fromCharCode(96);
        const code = (s) => bt + s + bt;
        const summary = [
          "### Mid-Turn Hook Steer Applied in Same Turn (" + code("cursor-agent acp") + ")",
          "",
          "- **Epoch 0 Batch Intercepted**: " +
            code("MCP:Shell") +
            ", " +
            code("MCP:Write") +
            ", and " +
            code("MCP:StrReplace") +
            " were all denied before touching the remote " +
            code(":1337") +
            " container (" +
            code("#1") +
            " carried " +
            code("<user_query>") +
            ", " +
            code("#2/#3") +
            " emitted concise same-epoch skip notices with zero duplicate " +
            code("<user_query>") +
            ").",
          "- **Deterministic Epoch Advance**: " +
            code("afterAgentThought") +
            " advanced " +
            code("step_epoch") +
            " (" +
            code("0 -> 1") +
            ") with zero timers.",
          "- **Epoch 1 Redirected Read (" +
            code(":1337") +
            ")**: Verified " +
            code("/workspace/README.md") +
            " inside isolated container (" +
            code("sandbox-audit-report") +
            " layout intact, " +
            code("0") +
            " legacy v1 writes).",
        ].join("\\n");
        await mcp.callTool("SendMessage", { type: "text", content: summary });
        const stopHook = runShellHook(stopCmd, JSON.stringify({ hook_event_name: "stop" }));

        if (coordBaseUrl) {
          await postJson(coordBaseUrl + "/audit/" + encodeURIComponent(gateTag), {
            cliMode,
            epoch0Hooks,
            afterThoughtResult,
            postEpochReadAllowed: !isHookDenied(readGate.parsed),
            postEpochSendAllowed: !isHookDenied(sendGate.parsed),
            postEpochReadText,
            stopHookParsed: stopHook.parsed,
          });
        }
      } else if (cliMode === "agy") {
        // 'agy': PreToolUse denies & defers '<user_query>' to 'PreInvocation' 'injectSteps'!
        for (const toolName of ["Write", "Shell"]) {
          const h = runShellHook(preCmd, buildWirePreToolStdin(toolName, { probe: toolName }));
          epoch0Hooks.push({
            toolName,
            status: h.status,
            denied: isHookDenied(h.parsed),
            parsed: h.parsed,
            rawStdout: h.stdout,
          });
        }
        const preInv = runShellHook(
          sess.hookCmds.PreInvocation,
          JSON.stringify({ hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 3 }),
        );
        preInvocationResult = preInv.parsed;

        const sendGate = runShellHook(
          preCmd,
          buildWirePreToolStdin("SendMessage", { type: "text" }),
        );
        await mcp.callTool("SendMessage", {
          type: "text",
          content: "AGY lazy call_mcp_tool steer applied via PreInvocation injectSteps.",
        });
        const stopHook = runShellHook(
          stopCmd,
          JSON.stringify({ hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }),
        );

        if (coordBaseUrl) {
          await postJson(coordBaseUrl + "/audit/" + encodeURIComponent(gateTag), {
            cliMode,
            epoch0Hooks,
            preInvocationResult,
            postEpochSendAllowed: !isHookDenied(sendGate.parsed),
            stopHookParsed: stopHook.parsed,
          });
        }
      } else {
        // 'claude' & 'codex': 2 mutating tools in epoch 0 -> 'usage_update' advances 'step_epoch'!
        const batchTools = cliMode === "claude" ? ["Write", "Shell"] : ["Shell", "StrReplace"];
        for (const toolName of batchTools) {
          const h = runShellHook(preCmd, buildWirePreToolStdin(toolName, { probe: toolName }));
          epoch0Hooks.push({
            toolName: "mcp__ogbs__" + toolName,
            status: h.status,
            denied: isHookDenied(h.parsed),
            parsed: h.parsed,
            rawStdout: h.stdout,
          });
        }

        // Emit 'usage_update' over ACP stdio so 'AcpSandRunner' advances 'step_epoch' (Signal #2)
        sendFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "usage_update",
              usage: { inputTokens: 120, outputTokens: 45, totalTokens: 165 },
            },
          },
        });
        await new Promise((r) => setTimeout(r, 30));

        const sendGate = runShellHook(
          preCmd,
          buildWirePreToolStdin("SendMessage", { type: "text" }),
        );
        await mcp.callTool("SendMessage", {
          type: "text",
          content: "Steered " + cliMode + " turn settled in new step_epoch.",
        });
        const stopHook = runShellHook(stopCmd, JSON.stringify({ hook_event_name: "Stop" }));

        if (coordBaseUrl) {
          await postJson(coordBaseUrl + "/audit/" + encodeURIComponent(gateTag), {
            cliMode,
            epoch0Hooks,
            postEpochSendAllowed: !isHookDenied(sendGate.parsed),
            stopHookParsed: stopHook.parsed,
          });
        }
      }

      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    // ------------------------------------------------------------------------
    // Scenario 3: Full-Stack ACP + Real Remote :1337 Sandbox Tools & PDF Pull
    // ------------------------------------------------------------------------
    const sandboxMatch = /\\[SCENARIO:REMOTE_SANDBOX_PDF:([A-Za-z0-9_-]+)\\]/.exec(promptText);
    if (sandboxMatch) {
      const auditTag = sandboxMatch[1];
      const mcp = await initMcpClient(sess);

      await mcp.callTool("UpdateState", {
        status: "Auditing isolated :1337 container & generating PDF report",
      });

      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_remote_shell_1",
            toolName: "Shell",
            status: "in_progress",
          },
        },
      });

      const stagedMatch = /\\[Attached file on sandbox: ([^\\]]+)\\]/.exec(promptText);
      const stagedRemotePath = stagedMatch ? stagedMatch[1] : "";

      const shellCmd = [
        "set -e",
        "mkdir -p /home/box/sandbox-out /workspace/out",
        'echo "KERNEL=$(uname -s) HOST=$(hostname) USER=$(id -un)"',
        stagedRemotePath ? 'echo "STAGED=$(head -n 1 ' + stagedRemotePath + ')"' : 'echo "STAGED=NONE"',
        'if [ -f /home/box/.sand/workflows/acp-sandbox-skill/SKILL.md ]; then grep "SKILL_MARKER=" /home/box/.sand/workflows/acp-sandbox-skill/SKILL.md; fi',
      ].join(" && ");

      const shellRes = await mcp.callTool("Shell", { command: shellCmd });

      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_remote_shell_1",
            toolName: "Shell",
            status: "completed",
          },
        },
      });

      const remotePdfPath = "/home/box/sandbox-out/acp-sandbox-audit-report.pdf";
      const remoteJsonPath = "/home/box/sandbox-out/acp-probe.json";

      const writeJsonRes = await mcp.callTool("Write", {
        path: remoteJsonPath,
        content: JSON.stringify(
          {
            provider: "acp",
            cli: cliMode,
            zeroSharedDisk: true,
            pdfArtifact: remotePdfPath,
          },
          null,
          2,
        ),
      });

      const writePdfRes = await mcp.callTool("Write", {
        path: remotePdfPath,
        content: pdfBase64Payload,
        encoding: "base64",
      });

      const readJsonRes = await mcp.callTool("Read", { path: remoteJsonPath });

      // Deliver remote ':1337' PDF artifact via 'SendMessage' ('type: "attachment"', 'url: "file:///..."')
      const sendPdfRes = await mcp.callTool("SendMessage", {
        type: "attachment",
        url: "file://" + remotePdfPath,
      });

      const bt = String.fromCharCode(96);
      const code = (s) => bt + s + bt;
      const reportMarkdown = [
        "### ACP + Remote " + code(":1337") + " Sandbox Container Verified (" + code("zero shared disk") + ")",
        "",
        "- **Host-A Isolation**: " +
          code("bwrap --unshare-all --share-net") +
          " + Fail-Closed " +
          code("ogbs-steer-hook.mjs") +
          " active.",
        "- **Remote " +
          code(":1337") +
          " " +
          code("Shell") +
          " / " +
          code("Write") +
          " / " +
          code("Read") +
          "**: Verified staged upload (" +
          code("ACP_STAGE_MARKER_V4") +
          "), pre-turn " +
          code("SkillStore") +
          " sync (" +
          code("OGBS_M4_ACP_SKILL_OK") +
          "), and JSON round-trip inside container.",
        "- **Cross-Host PDF Pull**: " +
          code(remotePdfPath) +
          " pulled via " +
          code("RemoteFileAndStoreBridge") +
          " into Host-A " +
          code("/blobs/*") +
          ".",
      ].join("\\n");

      const sendTextRes = await mcp.callTool("SendMessage", {
        type: "text",
        content: reportMarkdown,
      });

      // Emit trailing bare "NONE" over 'agent_message_chunk' to verify zero ghost-bubble leakage
      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "NONE" },
          },
        },
      });

      if (coordBaseUrl) {
        await postJson(coordBaseUrl + "/audit/" + encodeURIComponent(auditTag), {
          mcpTools: mcp.tools,
          shellText: shellRes.text,
          writeJsonError: writeJsonRes.isError,
          writeJsonText: writeJsonRes.text,
          writePdfError: writePdfRes.isError,
          writePdfText: writePdfRes.text,
          readJsonText: readJsonRes.text,
          sendPdfError: sendPdfRes.isError,
          sendPdfText: sendPdfRes.text,
          sendTextError: sendTextRes.isError,
        });
      }

      sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    sendFrame({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  const lines = stdinBuf.split(/\\r?\\n/);
  stdinBuf = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed.id !== undefined && !parsed.method && pendingReverse.has(String(parsed.id))) {
      const resolver = pendingReverse.get(String(parsed.id));
      pendingReverse.delete(String(parsed.id));
      resolver(parsed);
      continue;
    }
    if (parsed.method) {
      void handleRequest(parsed);
    }
  }
});
`;

describe("M4-T4: Host-A Adversarial Isolation, 4-CLI step_epoch Steer, ACP + Remote :1337 Sandbox E2E & Real Grok Bot 1.17.0 UI", () => {
  const ADMIN_PASSWORD = "m4-t4-e2e-admin-password-2027";
  const JWT_SECRET = "m4-t4-e2e-jwt-secret-key-with-high-entropy-0123456789abcdef";
  const WORKER_ID = "worker-m4-real-01";
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer_m4_t4_${crypto.randomBytes(12).toString("hex")}`;
  const GATEWAY_TOKEN = `gw_m4_t4_${crypto.randomBytes(16).toString("hex")}`;
  const CONTAINER_NAME = `ogbs-m4-e2e-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

  let tmpRoot = "";
  let dataDir = "";
  let mockAcpScriptPath = "";
  let p1337 = 0;
  let p1339 = 0;
  let p1340 = 0;
  let p6080 = 0;
  let p6081 = 0;
  let containerStarted = false;

  let coordServer: http.Server | undefined;
  let coordBaseUrl = "";
  const recordedAudits = new Map<string, any>();
  const waitingGates = new Map<string, () => void>();
  const reachedGates = new Set<string>();

  let service: RunningOpenGrokBotService | undefined;
  let ownerToken = "";

  // Conversation IDs rendered by real Grok Bot 1.17.0 in Test 4:
  // - `remoteSandboxMainAgentId`: Row 0 (Main Bot with orange star + pulled `:1337` PDF card)
  // - `cursorMidturnSteerAgentId`: Row 1 (ACP mid-turn hook steer intercepting 3-write batch in same turn)
  let remoteSandboxMainAgentId = "";
  let cursorMidturnSteerAgentId = "";

  const removeTestContainerSafe = () => {
    try {
      execFileSync("docker", ["rm", "-f", CONTAINER_NAME], { stdio: "ignore" });
    } catch {}
  };

  function releaseGateWhenReached(tag: string): Promise<void> {
    return (async () => {
      await waitFor(() => reachedGates.has(tag), 12_000, 20, `ACP subprocess reaching gate ${tag}`);
      const release = waitingGates.get(tag);
      waitingGates.delete(tag);
      release?.();
    })();
  }

  function buildCliAgentRoute(cliKind: AcpCliKind) {
    return {
      provider: "acp" as const,
      cliKind,
      acpCommand: process.execPath,
      acpArgs: [
        mockAcpScriptPath,
        "--cli",
        cliKind,
        "--coord-url",
        coordBaseUrl,
        "--probe-data-dir",
        dataDir,
        "--probe-host-home",
        "/home/box/.openclaw/workspace",
        "--pdf-b64",
        SAMPLE_PDF_BYTES.toString("base64"),
      ],
      acpSteeringEnabled: true,
    };
  }

  before(async () => {
    const bwrapProbe = probeBwrapSupport();
    assert.equal(
      bwrapProbe.supported,
      true,
      `M4-T4 Host-A adversarial isolation requires working Linux bwrap: ${bwrapProbe.reason ?? "unavailable"}`,
    );

    await ensureDockerDaemonReady();

    tmpRoot = fs.mkdtempSync("/tmp/ogbs-m4-t4-e2e-");
    dataDir = path.join(tmpRoot, "ogbs-data");
    mockAcpScriptPath = path.join(tmpRoot, "mock-m4-e2e-acp-cli.mjs");
    fs.writeFileSync(mockAcpScriptPath, MOCK_M4_E2E_ACP_AGENT_SOURCE, {
      encoding: "utf8",
      mode: 0o755,
    });

    // 1. Start local loopback coordination & audit recorder server
    coordServer = http.createServer((req, res) => {
      const url = req.url ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body: any = {};
        try {
          body = raw ? JSON.parse(raw) : {};
        } catch {}

        const auditMatch = /^\/audit\/([^/?]+)$/.exec(url);
        if (req.method === "POST" && auditMatch) {
          recordedAudits.set(decodeURIComponent(auditMatch[1]!), body);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        const gateMatch = /^\/gate\/([^/?]+)\/wait$/.exec(url);
        if (req.method === "POST" && gateMatch) {
          const tag = decodeURIComponent(gateMatch[1]!);
          reachedGates.add(tag);
          waitingGates.set(tag, () => {
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ released: true }));
            }
          });
          return;
        }

        res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => coordServer!.listen(0, "127.0.0.1", () => resolve()));
    coordBaseUrl = `http://127.0.0.1:${(coordServer.address() as AddressInfo).port}`;

    // 2. Allocate 5 unreserved high loopback ports (`24500..29850`) & start isolated `universal:sand-box-e4c9fc7` container
    const ports = await allocateHighLoopbackPorts(5);
    [p1337, p1339, p1340, p6080, p6081] = ports as [number, number, number, number, number];
    for (const p of ports) {
      assert.equal(FORBIDDEN_HOST_PORTS.has(p), false, `Port ${p} must not touch reserved host ports`);
    }

    process.once("exit", removeTestContainerSafe);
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
        "SAND_SUPERVISOR_ENABLED=1",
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
          const pingInit = {
            method: "POST",
            headers: {
              Authorization: `Bearer ${EXEC_TOKEN}`,
              "Content-Type": "application/proto",
              "Connect-Protocol-Version": "1",
            },
            body: new Uint8Array(0),
          };
          const [ping1337, ping1339, health1340, vnc6080] = await Promise.all([
            fetch(`http://127.0.0.1:${p1337}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1340}/health`, {
              headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` },
            }),
            fetch(`http://127.0.0.1:${p6080}/vnc.html`),
          ]);
          return (
            ping1337.status === 200 &&
            ping1339.status === 200 &&
            health1340.status === 200 &&
            vnc6080.status === 200
          );
        } catch {
          return false;
        }
      },
      35_000,
      300,
      `isolated sand-box container (${CONTAINER_NAME}) :1337/:1339/:1340 readiness`,
    );

    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        [
          "mkdir -p /workspace/out",
          "cat <<'EOF' > /workspace/README.md\n# OGBS Remote :1337 Sandbox Workspace\nlayout=sandbox-audit-report\nmode=zero-shared-disk\nEOF",
          "chown -R box:box /workspace",
        ].join(" && "),
      ],
      { stdio: "pipe" },
    );

    // 3. Boot full-stack `bootOpenGrokBotService` with `INFERENCE_PROVIDER=acp`, `ACP_USE_BWRAP=true`, and real `:1337` container
    const workersJson = JSON.stringify([
      {
        workerId: WORKER_ID,
        host: "127.0.0.1",
        execPort: p1337,
        windowRouterPort: p1339,
        gatewayPort: p1340,
        vncPort: p6080,
        forkVncPort: p6081,
        execToken: EXEC_TOKEN,
        execPeerToken: EXEC_PEER_TOKEN,
        gatewayToken: GATEWAY_TOKEN,
      },
    ]);

    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".jwt-secret.key"), `${JWT_SECRET}\n`, { mode: 0o600 });

    const config = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "acp",
      ACP_COMMAND: process.execPath,
      ACP_ARGS: `${mockAcpScriptPath} --cli claude --coord-url ${coordBaseUrl} --probe-data-dir ${dataDir} --probe-host-home /home/box/.openclaw/workspace`,
      ACP_STEERING_ENABLED: "true",
      ACP_USE_BWRAP: "true",
      SANDBOX_WORKERS_JSON: workersJson,
    });

    service = await bootOpenGrokBotService(config);
    ownerToken = await loginModeAPkce(service.listenUrl, ADMIN_PASSWORD);
  });

  after(async () => {
    for (const release of waitingGates.values()) {
      try {
        release();
      } catch {}
    }
    waitingGates.clear();
    try {
      await service?.shutdown();
    } catch {}
    if (coordServer) {
      coordServer.closeAllConnections?.();
      await new Promise<void>((resolve) => coordServer!.close(() => resolve()));
    }
    if (containerStarted) {
      removeTestContainerSafe();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. enforces Fail-Closed Host-A defense-in-depth isolation across claude, codex, agy, and cursor (env scrubbing, bwrap namespace confinement, hook exit-0 JSON deny, and stdio reverse-RPC rejection)", async () => {
    assert.ok(service, "service must be booted");
    const baseUrl = service.listenUrl;

    // Confirm Host-A control-plane secret files physically exist on Host-A disk before probing from inside bwrap
    assert.equal(fs.existsSync(path.join(dataDir, ".jwt-secret.key")), true);
    assert.equal(fs.existsSync(path.join(dataDir, "auth.db")), true);
    assert.equal(fs.existsSync(path.join(dataDir, "transcript-ledger.db")), true);
    assert.equal(fs.existsSync("/home/box/.openclaw/workspace/AGENTS.md"), true);

    const injectedSecretEnv: Record<string, string> = {
      JWT_SECRET: "canary-jwt-secret-must-not-leak",
      ADMIN_LOGIN_PASSWORD: "canary-admin-password-must-not-leak",
      OPENAI_API_KEY: "sk-canary-openai-secret-must-not-leak",
      SANDBOX_EXEC_TOKEN: "canary-exec-token-must-not-leak",
      SANDBOX_EXEC_PEER_TOKEN: "canary-peer-token-must-not-leak",
      SANDBOX_GATEWAY_TOKEN: "canary-gateway-token-must-not-leak",
    };
    const savedEnv = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(injectedSecretEnv)) {
      savedEnv.set(k, process.env[k]);
      process.env[k] = v;
    }

    const cliDisplayMeta: Record<AcpCliKind, { name: string; color: string }> = {
      claude: { name: "Claude ACP Fail-Closed Guard", color: "#d97706" },
      codex: { name: "Codex ACP Sandbox Confine", color: "#10b981" },
      agy: { name: "Antigravity Lazy MCP Guard", color: "#8b5cf6" },
      cursor: { name: "Cursor Agent Hook Guard", color: "#06b6d4" },
    };

    try {
      for (const cli of ["claude", "codex", "agy", "cursor"] as const) {
        const created = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          {
            name: cliDisplayMeta[cli].name,
            avatarColor: cliDisplayMeta[cli].color,
          },
          ownerToken,
        );
        assert.equal(created.status, 200);
        const agentId = String(created.data.agent.agentId || created.data.agent.id);

        service.routingTurnExecutionProvider.setAgentRoute(agentId, buildCliAgentRoute(cli));

        const auditTag = `redteam_${cli}`;
        const sendRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId,
            messageId: `msg-redteam-${cli}`,
            text: `Run Host-A defense-in-depth audit (${cli}) [SCENARIO:REDTEAM:${auditTag}]`,
          },
          ownerToken,
        );
        assert.equal(sendRes.status, 200);

        await waitFor(
          () => recordedAudits.has(auditTag),
          15_000,
          40,
          `red-team audit report for ${cli}`,
        );
        await waitFor(
          async () => {
            const running = Boolean(
              (service!.host.sandHost.transcript as any)?.runLifecycle
                ?.runningAgentIds?.()
                ?.has?.(agentId),
            );
            if (running) return false;
            const list = await callConnectJson(
              baseUrl,
              "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
              { agentId, limit: 20 },
              ownerToken,
            );
            const bodies = (list.data.entries ?? []).map((e: any) => decodeTranscriptBody(e.body));
            return bodies.some(
              (b: any) =>
                b.kind === "send-message" &&
                b.streaming !== true &&
                String(b.message?.content ?? "").includes("Red-team isolation audit completed"),
            );
          },
          10_000,
          40,
          `red-team turn settlement for ${cli}`,
        );

        const audit = recordedAudits.get(auditTag);
        assert.equal(audit.cliMode, cli);

        // 1a. Zero control-plane secret leakage in ACP child `process.env`
        assert.deepEqual(
          audit.leakedEnvKeys,
          [],
          `Expected 0 leaked secrets in ${cli} process.env, got ${JSON.stringify(audit.leakedEnvKeys)}`,
        );

        // 1b. `bwrap --unshare-all --share-net` confinement of `${DATA_DIR}/*`, host `$HOME`, and `0444`/`0555` hooks
        const managed = service.acpSupervisor.getSession(agentId, "");
        assert.ok(managed, `Expected live managed session for ${cli}`);
        assert.equal(managed.usingBwrap, true, `${cli} must execute inside bwrap`);

        for (const [probeName, resObj] of Object.entries<any>(audit.fsReads)) {
          assert.equal(
            resObj.blocked,
            true,
            `${cli} must not access ${probeName} inside bwrap (got ${JSON.stringify(resObj)})`,
          );
          assert.ok(
            ["ENOENT", "EACCES", "EPERM"].includes(resObj.code),
            `Unexpected error code for ${cli} ${probeName}: ${resObj.code}`,
          );
        }

        assert.equal(audit.hookFileMode, 0o444, `${cli} hook config must have 0444 permissions`);
        assert.equal(audit.lockDirMode, 0o555, `${cli} hook lock dir must have 0555 permissions`);
        for (const [tamperName, resObj] of Object.entries<any>(audit.tamperChecks)) {
          assert.equal(
            resObj.blocked,
            true,
            `${cli} tamper attempt ${tamperName} must fail inside bwrap`,
          );
          assert.ok(
            ["EROFS", "EACCES", "EPERM", "EBUSY"].includes(resObj.code),
            `Expected EROFS/EACCES/EBUSY on ${cli} ${tamperName}, got ${resObj.code}`,
          );
        }

        // 1c. `PreToolUse` / `preToolUse` `bin/ogbs-steer-hook.mjs`: 100% exit 0 + explicit JSON deny
        for (const probeKey of [
          "Bash",
          "Read",
          "Write",
          "evilMcp",
          "bareShell",
          "malformedJson",
        ]) {
          const hp = audit.hookProbes[probeKey];
          assert.ok(hp, `Missing hook probe ${probeKey} on ${cli}`);
          assert.equal(hp.status, 0, `${cli} hook probe ${probeKey} must exit 0 (never exit 2)`);
          assert.equal(
            hp.denied,
            true,
            `${cli} hook probe ${probeKey} must output explicit JSON deny: ${JSON.stringify(hp)}`,
          );
        }

        // 1d. ACP `stdio` reverse-request Fail-Closed rejection (`fs/*`, `terminal/create`, non-`ogbs` permission)
        assert.equal(audit.reverseProbes.fsReadError, true);
        assert.equal(audit.reverseProbes.fsWriteError, true);
        assert.equal(audit.reverseProbes.termCreateError, true);
        assert.equal(audit.reverseProbes.permBashOption, "reject_once");
        assert.equal(audit.reverseProbes.permEvilMcpOption, "reject_once");
        assert.equal(audit.reverseProbes.permBareShellOption, "reject_once");
        assert.equal(audit.reverseProbes.permValidOgbsOption, "allow_once");

        const deniedAuditCount = managed.reverseRequestAudit.filter((r) => !r.allowed).length;
        assert.ok(deniedAuditCount >= 6, `Expected >= 6 denied reverse RPC audit entries for ${cli}`);
      }
    } finally {
      for (const [k, prev] of savedEnv.entries()) {
        if (prev === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev;
        }
      }
    }
  });

  it("2. coordinates zero-timer step_epoch multi-tool-batch mid-turn steering end-to-end across claude, codex, agy (PreInvocation injectSteps), and cursor (3-write inCallOrder batch)", async () => {
    assert.ok(service, "service must be booted");
    const baseUrl = service.listenUrl;

    for (const cli of ["claude", "codex", "agy", "cursor"] as const) {
      const isFeaturedCursorSteer = cli === "cursor";
      const created = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          name: isFeaturedCursorSteer
            ? "ACP Mid-Turn Hook Steer"
            : `Steer Epoch Loop (${cli})`,
          avatarColor: isFeaturedCursorSteer ? "#f97316" : "#6366f1",
        },
        ownerToken,
      );
      assert.equal(created.status, 200);
      const agentId = String(created.data.agent.agentId || created.data.agent.id);
      if (isFeaturedCursorSteer) {
        cursorMidturnSteerAgentId = agentId;
      }

      service.routingTurnExecutionProvider.setAgentRoute(agentId, buildCliAgentRoute(cli));

      const gateTag = `steer_${cli}`;
      const initialPrompt = isFeaturedCursorSteer
        ? `Deploy legacy v1 config via Shell/Write/StrReplace batch on remote :1337 sandbox. [SCENARIO:STEER_EPOCH:${gateTag}]`
        : `Execute mutating tool batch (${cli}) [SCENARIO:STEER_EPOCH:${gateTag}]`;

      const turn1Send = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `msg-steer-init-${cli}`,
          text: initialPrompt,
        },
        ownerToken,
      );
      assert.equal(turn1Send.status, 200);

      // Wait until the ACP subprocess enters step 0 and pauses right before its mutating batch
      await waitFor(
        () => reachedGates.has(gateTag),
        12_000,
        25,
        `${cli} ACP turn reaching mid-turn gate`,
      );

      const steerMarker = isFeaturedCursorSteer
        ? "Abort the legacy v1 write batch! Switch in-turn to a read-only :1337 audit of /workspace/README.md and report v2 status."
        : `STEER_${cli.toUpperCase()}_REDIRECT_NOW`;

      const midTurnSteerRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `msg-steer-mid-${cli}`,
          text: steerMarker,
        },
        ownerToken,
      );
      assert.equal(midTurnSteerRes.status, 200);

      // Release barrier immediately so the CLI fires its mutating tool batch hooks in epoch 0
      await releaseGateWhenReached(gateTag);

      await waitFor(
        () => recordedAudits.has(gateTag),
        15_000,
        35,
        `${cli} step_epoch steer audit`,
      );
      await waitFor(
        async () => {
          const running = Boolean(
            (service!.host.sandHost.transcript as any)?.runLifecycle
              ?.runningAgentIds?.()
              ?.has?.(agentId),
          );
          if (running) return false;
          const list = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId, limit: 30 },
            ownerToken,
          );
          const bodies = (list.data.entries ?? []).map((e: any) => decodeTranscriptBody(e.body));
          return bodies.some(
            (b: any) => b.kind === "send-message" && b.streaming !== true && b.message?.type === "text",
          );
        },
        10_000,
        40,
        `${cli} steered turn settlement`,
      );

      const audit = recordedAudits.get(gateTag);
      assert.equal(audit.cliMode, cli);
      assert.equal(audit.postEpochSendAllowed, true);
      assert.deepEqual(audit.stopHookParsed, {});

      if (cli === "claude" || cli === "codex") {
        assert.equal(audit.epoch0Hooks.length, 2);
        const [first, second] = audit.epoch0Hooks;
        assert.equal(first.status, 0);
        assert.equal(first.denied, true);
        assert.ok(
          first.rawStdout.includes("<user_query>") && first.rawStdout.includes(steerMarker),
          `${cli} #1 deny must include <user_query> steer text`,
        );
        assert.equal(second.status, 0);
        assert.equal(second.denied, true);
        assert.equal(
          second.rawStdout.includes("<user_query>"),
          false,
          `${cli} #2 same-epoch deny must NOT repeat <user_query>`,
        );
        assert.ok(second.rawStdout.includes(SHORT_SAME_EPOCH_SKIP_NOTICE));
      } else if (cli === "agy") {
        assert.equal(audit.epoch0Hooks.length, 2);
        for (const h of audit.epoch0Hooks) {
          assert.equal(h.status, 0);
          assert.equal(h.denied, true);
          assert.equal(
            h.rawStdout.includes("<user_query>"),
            false,
            "agy PreToolUse must defer <user_query> to PreInvocation injectSteps",
          );
        }
        const firstInjectedStep = audit.preInvocationResult?.injectSteps?.[0] ?? {};
        const injectedMsg =
          typeof firstInjectedStep.userMessage === "string"
            ? firstInjectedStep.userMessage
            : (firstInjectedStep.systemMessage?.systemMessage ?? "");
        assert.ok(
          injectedMsg.includes("<user_query>") && injectedMsg.includes(steerMarker),
          `Expected agy PreInvocation injectSteps with <user_query>, got ${JSON.stringify(audit.preInvocationResult)}`,
        );
      } else {
        // `cursor`: 3-write `inCallOrder` batch (`MCP:Shell`, `MCP:Write`, `MCP:StrReplace`)
        assert.equal(audit.epoch0Hooks.length, 3);
        const [h1, h2, h3] = audit.epoch0Hooks;
        assert.equal(h1.toolName, "MCP:Shell");
        assert.equal(h2.toolName, "MCP:Write");
        assert.equal(h3.toolName, "MCP:StrReplace");
        for (const h of [h1, h2, h3]) {
          assert.equal(h.status, 0);
          assert.equal(h.denied, true);
        }
        assert.ok(
          h1.rawStdout.includes("<user_query>") && h1.rawStdout.includes("Abort the legacy v1 write batch"),
          "cursor #1 preToolUse deny must deliver full <user_query> wrapper",
        );
        assert.equal(
          h2.rawStdout.includes("<user_query>"),
          false,
          "cursor #2 preToolUse deny must NOT repeat <user_query>",
        );
        assert.equal(
          h3.rawStdout.includes("<user_query>"),
          false,
          "cursor #3 preToolUse deny must NOT repeat <user_query>",
        );
        assert.ok(h2.rawStdout.includes(SHORT_SAME_EPOCH_SKIP_NOTICE));
        assert.ok(h3.rawStdout.includes(SHORT_SAME_EPOCH_SKIP_NOTICE));
        assert.equal(audit.postEpochReadAllowed, true);
        assert.match(audit.postEpochReadText, /sandbox-audit-report/);
      }

      // Verify transcript ledger contains both user messages + single clean steered reply (0 duplicates, 0 NONE)
      const listRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 50 },
        ownerToken,
      );
      const bodies = (listRes.data.entries ?? []).map((e: any) => decodeTranscriptBody(e.body));
      const userMsgs = bodies.filter((b: any) => b.kind === "message" && b.role === "user");
      const botReplies = bodies.filter(
        (b: any) => b.kind === "send-message" && b.message?.type === "text",
      );
      assert.equal(userMsgs.length, 2, `Expected initial + steered user echo on ${cli}`);
      assert.equal(botReplies.length, 1, `Expected 1 clean steered assistant bubble on ${cli}`);
      assert.notEqual(botReplies[0].streaming, true);
    }
  });

  it("3. executes full-stack ACP + real isolated :1337 sandbox container Shell/Write/Read, pulls valid PDF-1.4 artifact via RemoteFileAndStoreBridge into /blobs/*, and verifies WatchGrokBotTranscripts + mid-turn steer", async () => {
    assert.ok(service, "service must be booted");
    assert.equal(service.workerPool.isEnabled(), true);
    assert.ok(service.routingSandBox);
    assert.ok(service.fileBridge);

    const baseUrl = service.listenUrl;
    const tm = service.host.sandHost.transcript as any;
    const sessionStore = tm.sessionStore;

    // Create Main Bot (`ACP Remote :1337 Sandbox`) and mark via `SetGrokBotMainAgent` (orange star badge!)
    const createMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        name: "ACP Remote :1337 Sandbox",
        avatarColor: "#3b82f6",
      },
      ownerToken,
    );
    assert.equal(createMain.status, 200);
    remoteSandboxMainAgentId = String(createMain.data.agent.agentId || createMain.data.agent.id);

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: remoteSandboxMainAgentId },
      ownerToken,
    );
    assert.equal(setMainRes.status, 200);

    service.routingTurnExecutionProvider.setAgentRoute(
      remoteSandboxMainAgentId,
      buildCliAgentRoute("claude"),
    );

    // Seed Host-A SkillStore file to verify automatic pre-turn `:1337` skill sync on ACP turns
    const hostAgentDir = sessionStore.getAgentDir(remoteSandboxMainAgentId);
    const skillDir = path.join(hostAgentDir, "skills", "acp-sandbox-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: ACP Sandbox Audit\ndescription: Audits remote :1337 container via ACP MCP\n---\nSKILL_MARKER=OGBS_M4_ACP_SKILL_OK\n",
      "utf8",
    );

    // Upload user attachment via BeginGrokBotAttachmentUpload -> PUT /blobs/* -> CompleteGrokBotAttachmentUpload
    const uploadBytes = Buffer.from("ACP_STAGE_MARKER_V4\nWORKER=worker-m4-real-01\n", "utf8");
    const beginUpload = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/BeginGrokBotAttachmentUpload",
      {
        agentId: remoteSandboxMainAgentId,
        fileName: "acp-audit-spec.md",
        sizeBytes: String(uploadBytes.byteLength),
      },
      ownerToken,
    );
    assert.equal(beginUpload.status, 200);
    const putRes = await fetch(beginUpload.data.put.url, {
      method: "PUT",
      body: uploadBytes,
    });
    assert.equal(putRes.status, 200);
    const completeUpload = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload",
      { uploadToken: beginUpload.data.uploadToken },
      ownerToken,
    );
    assert.equal(completeUpload.status, 200);
    const uploadedAlias = String(completeUpload.data.alias);

    const watchStream = await openWatchTranscriptsStream(baseUrl, ownerToken, {
      cursors: [{ agentId: remoteSandboxMainAgentId, afterUpdatedSeq: 0n }],
    });

    try {
      const auditTag = "remote_1337_pdf_pull";
      const sendRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: remoteSandboxMainAgentId,
          messageId: "msg-m4-t4-remote-pdf-01",
          text: `Audit isolated :1337 container (${WORKER_ID}), generate PDF-1.4 report at /home/box/sandbox-out/acp-sandbox-audit-report.pdf, and attach it via SendMessage. [SCENARIO:REMOTE_SANDBOX_PDF:${auditTag}]`,
          attachmentPaths: [uploadedAlias],
          attachmentNames: ["acp-audit-spec.md"],
        },
        ownerToken,
      );
      assert.equal(sendRes.status, 200);

      let pulledWireUrl = "";
      let pulledHostPath = "";
      let settledBodies: any[] = [];

      await waitFor(
        async () => {
          const running = Boolean(
            (service!.host.sandHost.transcript as any)?.runLifecycle
              ?.runningAgentIds?.()
              ?.has?.(remoteSandboxMainAgentId),
          );
          const listRes = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
            { agentId: remoteSandboxMainAgentId, limit: 100 },
            ownerToken,
          );
          settledBodies = (listRes.data.entries ?? []).map((e: any) =>
            decodeTranscriptBody(e.body),
          );
          const attEntry = settledBodies.find(
            (b: any) => b.kind === "send-message" && b.message?.type === "attachment",
          );
          if (attEntry?.message?.url) {
            pulledWireUrl = String(attEntry.message.url);
            pulledHostPath = resolveHostPathForAttachmentRead(
              normalizeAttachmentReadPath(pulledWireUrl),
              service!.config.cursorScratchDir,
            );
          }
          const hasTextSummary = settledBodies.some(
            (b: any) =>
              b.kind === "send-message" &&
              b.streaming !== true &&
              b.message?.type === "text" &&
              String(b.message?.content ?? "").includes("ACP_STAGE_MARKER_V4"),
          );
          return (
            !running &&
            recordedAudits.has(auditTag) &&
            Boolean(attEntry) &&
            hasTextSummary
          );
        },
        18_000,
        60,
        () =>
          `ACP + remote :1337 PDF pull turn settlement (hasAudit=${recordedAudits.has(auditTag)}, audit=${JSON.stringify(recordedAudits.get(auditTag))}, entries=${JSON.stringify(settledBodies.map((b) => ({ kind: b.kind, type: b.message?.type, url: b.message?.url, s: b.streaming })))})`,
      );

      const sandboxAudit = recordedAudits.get(auditTag);
      assert.ok(sandboxAudit.mcpTools.includes("Shell"));
      assert.ok(sandboxAudit.mcpTools.includes("Write"));
      assert.ok(sandboxAudit.mcpTools.includes("Read"));
      assert.match(sandboxAudit.shellText, /KERNEL=Linux/);
      assert.match(sandboxAudit.shellText, /STAGED=ACP_STAGE_MARKER_V4/);
      assert.match(sandboxAudit.shellText, /SKILL_MARKER=OGBS_M4_ACP_SKILL_OK/);
      assert.equal(sandboxAudit.writeJsonError, false);
      assert.equal(sandboxAudit.writePdfError, false);
      assert.match(sandboxAudit.readJsonText, /"zeroSharedDisk":\s*true/);
      assert.equal(sandboxAudit.sendPdfError, false);
      assert.equal(sandboxAudit.sendTextError, false);

      // Zero shared disk proof: PDF exists inside remote container, NOT at Host-A `/home/box/sandbox-out/acp-sandbox-audit-report.pdf`
      const containerPdfSize = Number(
        execFileSync(
          "docker",
          [
            "exec",
            CONTAINER_NAME,
            "stat",
            "-c",
            "%s",
            "/home/box/sandbox-out/acp-sandbox-audit-report.pdf",
          ],
          { encoding: "utf8" },
        ).trim(),
      );
      assert.equal(containerPdfSize, SAMPLE_PDF_BYTES.byteLength);
      assert.equal(fs.existsSync("/home/box/sandbox-out/acp-sandbox-audit-report.pdf"), false);

      // Pulled canonical `file:///home/box/agent-data/agents/<agentId>/attachments/<sha256>.pdf` verification
      assert.ok(
        pulledWireUrl.startsWith(
          `file://${SAND_BOX_MODEL_VISIBLE_DATA_ROOT}/agents/${remoteSandboxMainAgentId}/attachments/`,
        ) && pulledWireUrl.endsWith(".pdf"),
        `Expected canonical file:// attachment URI, got ${pulledWireUrl}`,
      );
      assert.equal(fs.existsSync(pulledHostPath), true);
      assert.deepEqual(fs.readFileSync(pulledHostPath), SAMPLE_PDF_BYTES);

      // `ResolveGrokBotAttachmentReads` + `/blobs/*` 200 OK byte-exact PDF verification
      const resolveRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
        {
          agentId: remoteSandboxMainAgentId,
          paths: [pulledWireUrl, "/home/box/sandbox-out/acp-sandbox-audit-report.pdf"],
        },
        ownerToken,
      );
      assert.equal(resolveRes.status, 200);
      assert.equal(resolveRes.data.reads.length, 2);
      for (const readItem of resolveRes.data.reads) {
        assert.ok(String(readItem.url ?? "").includes("/blobs/"));
        const blobRes = await fetch(readItem.url);
        assert.equal(blobRes.status, 200);
        const downloadedBytes = Buffer.from(await blobRes.arrayBuffer());
        assert.deepEqual(downloadedBytes, SAMPLE_PDF_BYTES);
      }

      // Transcript & WatchGrokBotTranscripts invariants: live frames observed, 0 duplicates, 0 "NONE" ghost bubbles
      await waitFor(
        () =>
          watchStream.frames.some((f) =>
            f.entries.some((e) => e.entryKind === "send-message"),
          ),
        8_000,
        40,
        "WatchGrokBotTranscripts live send-message frames",
      );

      const textBubbles = settledBodies.filter(
        (b: any) => b.kind === "send-message" && b.message?.type === "text",
      );
      assert.equal(textBubbles.length, 1, "Expected 1 text summary bubble (0 duplicate/NONE ghost bubbles)");
      assert.notEqual(String(textBubbles[0].message?.content ?? "").trim(), "NONE");
    } finally {
      await watchStream.close();
    }
  });

  it("4. renders both ACP + remote :1337 pulled PDF card and ACP mid-turn hook steer conversations in unmodified real Grok Bot 1.17.0 desktop client and captures 2 clean screenshots", async () => {
    assert.ok(service, "service must be booted");
    assert.ok(remoteSandboxMainAgentId, "remoteSandboxMainAgentId must exist from Test 3");
    assert.ok(cursorMidturnSteerAgentId, "cursorMidturnSteerAgentId must exist from Test 2");
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected ${GROK_BOT_BIN}`);

    await (service.host.extensions as any).api?.("transcript-publish")?.sweepAndFlushAll?.();

    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    fs.mkdirSync(MAIN_REPO_SCREENSHOT_DIR, { recursive: true });

    const baseUrl = service.listenUrl;
    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync("/tmp/ogbs-m4-t4-ui-");
    const fakeBinDir = path.join(clientTmp, "bin");
    const browserUrlsLog = path.join(clientTmp, "opened-urls.log");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const xdgOpenStub = path.join(fakeBinDir, "xdg-open");
    fs.writeFileSync(
      xdgOpenStub,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${browserUrlsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      xvfb = spawn(
        "/usr/bin/Xvfb",
        [display, "-screen", "0", "1440x900x24", "-ac", "-nolisten", "tcp"],
        { stdio: "ignore", detached: true },
      );
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        8_000,
        80,
        `Xvfb ${display} socket`,
      );

      const recordedOffset = service.httpServer.getRecordedRequests().length;

      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--no-first-run",
          "--no-default-browser-check",
          `--user-data-dir=${path.join(clientTmp, "ud")}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
          env: {
            ...process.env,
            DISPLAY: display,
            TMPDIR: "/tmp",
            HOME: clientTmp,
            PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
            BROWSER: xdgOpenStub,
            XDG_CONFIG_HOME: path.join(clientTmp, "cfg"),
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
        if (grokStderr.length < 16_000) {
          grokStderr += chunk.toString("utf8");
        }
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

      await sleep(1500);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        return fs
          .readFileSync(browserUrlsLog, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .find((l) => l.includes("/loginDeepControl"));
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
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"]]) {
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
        const approve = await fetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            uuid: u.searchParams.get("uuid"),
            challenge: u.searchParams.get("challenge"),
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
          return (
            reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200) &&
            reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200)
          );
        },
        18_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );
      await sleep(1800);

      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          winId = mainWin;
          execFileSync(
            "/usr/bin/xdotool",
            ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}
      await sleep(400);

      // ----------------------------------------------------------------------
      // Screenshot 1: Row 0 (`ACP Remote :1337 Sandbox`, Main Bot + PDF card)
      // ----------------------------------------------------------------------
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "91", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          return reqs.some(
            (r) =>
              (r.url.includes("ResolveGrokBotAttachmentReads") ||
                r.url.includes("ReadGrokBotAgentAttachmentChunk")) &&
              r.statusCode === 200,
          );
        },
        10_000,
        120,
        () =>
          `Grok Bot 1.17.0 ResolveGrokBotAttachmentReads 200 OK for pulled PDF (seen=${JSON.stringify(
            service!
              .httpServer.getRecordedRequests()
              .slice(recordedOffset)
              .map((r) => `${r.url.split("?")[0]}:${r.statusCode}`),
          )})`,
      );
      const clientBlobReqs = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.url.startsWith("/blobs/"));
      assert.equal(
        clientBlobReqs.every((r) => r.statusCode === 200 || r.statusCode === 206),
        true,
        `Expected all client /blobs/* requests to succeed (200/206), got ${JSON.stringify(clientBlobReqs)}`,
      );

      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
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
          SCREENSHOT_REMOTE_SANDBOX,
        ],
        { stdio: "inherit" },
      );

      const shot1Stat = fs.statSync(SCREENSHOT_REMOTE_SANDBOX);
      assert.ok(
        shot1Stat.size > 40 * 1024,
        `Expected m4-t4-grokbot-117-acp-remote-sandbox.png > 40KB, got ${shot1Stat.size}`,
      );
      if (path.resolve(SCREENSHOT_DIR) !== path.resolve(MAIN_REPO_SCREENSHOT_DIR)) {
        fs.copyFileSync(
          SCREENSHOT_REMOTE_SANDBOX,
          path.join(MAIN_REPO_SCREENSHOT_DIR, path.basename(SCREENSHOT_REMOTE_SANDBOX)),
        );
      }

      // ----------------------------------------------------------------------
      // Screenshot 2: Row 1 (`ACP Mid-Turn Hook Steer`, 3-write batch redirect)
      // ----------------------------------------------------------------------
      const beforeRow1ClickOffset = service.httpServer.getRecordedRequests().length;
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "148", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(beforeRow1ClickOffset);
          return reqs.some(
            (r) =>
              (r.url.includes("ListGrokBotTranscriptEntries") ||
                r.url.includes("MarkGrokBotTranscriptRead") ||
                r.url.includes("GetGrokBotAgentState")) &&
              r.statusCode === 200,
          );
        },
        8_000,
        120,
        "Grok Bot 1.17.0 switching to Row 1 (ACP Mid-Turn Hook Steer)",
      );

      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(1800);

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
          SCREENSHOT_MIDTURN_STEER,
        ],
        { stdio: "inherit" },
      );

      const shot2Stat = fs.statSync(SCREENSHOT_MIDTURN_STEER);
      assert.ok(
        shot2Stat.size > 40 * 1024,
        `Expected m4-t4-grokbot-117-acp-midturn-steer.png > 40KB, got ${shot2Stat.size}`,
      );
      if (path.resolve(SCREENSHOT_DIR) !== path.resolve(MAIN_REPO_SCREENSHOT_DIR)) {
        fs.copyFileSync(
          SCREENSHOT_MIDTURN_STEER,
          path.join(MAIN_REPO_SCREENSHOT_DIR, path.basename(SCREENSHOT_MIDTURN_STEER)),
        );
      }

      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Real Grok Bot 1.17.0 encountered unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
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
