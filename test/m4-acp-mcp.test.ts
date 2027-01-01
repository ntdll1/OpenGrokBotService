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

import {
  AcpProcessSupervisor,
  buildBwrapSpawnSpec,
  buildSanitizedAcpEnv,
  detectAcpCliKind,
  evaluateAcpToolPermissionAllowlist,
  probeBwrapSupport,
  type AcpCliKind,
  type AcpReverseRequestAuditRecord,
  type AcpSessionUpdateEvent,
} from "../src/ogbs/acp/acp-process-supervisor.ts";
import {
  InternalMcpToolBridge,
  RESERVED_LOOPBACK_PORTS,
  createStandardOgbsTurnTools,
  extractToolJsonSchema,
  timingSafeTokenEquals,
  type OgbsSendMessageEvent,
  type OgbsUpdateStateEvent,
  type SteerDrainRequest,
} from "../src/ogbs/acp/internal-mcp-tool-bridge.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.4.0/m4-t2-grokbot-117-acp-mcp.png",
);

const TINY_1X1_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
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

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
// Realistic Multi-CLI Mock ACP 1.0 Agent Script (`claude` | `codex` | `agy` | `cursor`)
// ============================================================================

const MOCK_ACP_CLI_SCRIPT_SOURCE = `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const argv = process.argv.slice(2);
function getFlag(name) {
  const idx = argv.indexOf(name);
  return idx !== -1 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

const cliMode = getFlag("--mock-cli") || "claude";
const probeDataDir = getFlag("--probe-data-dir") || "";
const probeHostHome = getFlag("--probe-host-home") || "";
const geminiDirArg = getFlag("--gemini-dir") || "";
const appDataDirArg = getFlag("--app-data-dir") || "";

// Emit a benign non-JSON startup line on stdout & diagnostic on stderr to test parser resilience
process.stdout.write("[mock-acp-banner] booting cli=" + cliMode + "\\n");
process.stderr.write("[mock-acp-stderr] ready pid=" + process.pid + "\\n");

let nextReverseId = 9000;
const pendingReverse = new Map();
const sessions = new Map();
const activeCancellers = new Map();
let activePromptCount = 0;
let maxConcurrentPrompts = 0;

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

async function postJson(targetUrl, body, extraHeaders = {}) {
  const res = await fetch(targetUrl, {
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
  if (text && (res.headers.get("content-type") || "").includes("application/json")) {
    json = JSON.parse(text);
  }
  return { status: res.status, text, json };
}

async function runLegacySseMcpRoundtrip(sseUrl, authHeaders) {
  return await new Promise((resolve, reject) => {
    const u = new URL(sseUrl);
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: u.pathname + u.search,
        method: "GET",
        headers: {
          Accept: "text/event-stream",
          ...authHeaders,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error("SSE connect HTTP " + res.statusCode));
          return;
        }
        res.setEncoding("utf8");
        let buf = "";
        let endpointUrl = "";
        const rpcReplies = new Map();

        const processBlock = async (block) => {
          const lines = block.split(/\\r?\\n/);
          let eventType = "message";
          let dataLines = [];
          for (const l of lines) {
            if (l.startsWith("event:")) eventType = l.slice(6).trim();
            if (l.startsWith("data:")) dataLines.push(l.slice(5).trim());
          }
          const dataStr = dataLines.join("\\n");
          if (eventType === "endpoint" && dataStr) {
            endpointUrl = new URL(dataStr, sseUrl).href;
            await postJson(
              endpointUrl,
              {
                jsonrpc: "2.0",
                id: 101,
                method: "tools/list",
                params: {},
              },
              authHeaders,
            );
          } else if (eventType === "message" && dataStr) {
            const parsed = JSON.parse(dataStr);
            rpcReplies.set(parsed.id, parsed);
            if (parsed.id === 101) {
              req.destroy();
              resolve({
                endpointUrl,
                tools: (parsed.result?.tools ?? []).map((t) => t.name),
              });
            }
          }
        };

        res.on("data", (chunk) => {
          buf += chunk;
          let sep = buf.indexOf("\\n\\n");
          while (sep !== -1) {
            const block = buf.slice(0, sep);
            buf = buf.slice(sep + 2);
            if (block.trim() && !block.trim().startsWith(":")) {
              processBlock(block).catch(reject);
            }
            sep = buf.indexOf("\\n\\n");
          }
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function inspectEnvironmentAndHooks(cwd) {
  const secretKeys = [
    "ADMIN_LOGIN_PASSWORD",
    "JWT_SECRET",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "SANDBOX_EXEC_TOKEN",
    "SANDBOX_EXEC_PEER_TOKEN",
    "SANDBOX_GATEWAY_TOKEN",
    "SANDBOX_WORKERS_JSON",
    "OIDC_CLIENT_SECRET",
  ];
  const leakedSecrets = secretKeys.filter((k) => k in process.env);

  let hookPath = "";
  let mcpConfigPath = "";
  if (cliMode === "claude") {
    hookPath = path.join(cwd, ".claude", "settings.json");
    mcpConfigPath = path.join(cwd, ".mcp.json");
  } else if (cliMode === "codex") {
    hookPath = path.join(process.env.CODEX_HOME || "", "hooks.json");
    mcpConfigPath = path.join(process.env.CODEX_HOME || "", "mcp.json");
  } else if (cliMode === "agy") {
    hookPath = path.join(geminiDirArg, "config", "hooks.json");
    mcpConfigPath = path.join(geminiDirArg, "config", "mcp_config.json");
  } else {
    hookPath = path.join(cwd, ".cursor", "hooks.json");
    mcpConfigPath = path.join(cwd, ".cursor", "mcp.json");
  }

  const hookExists = fs.existsSync(hookPath);
  const hookContent = hookExists ? JSON.parse(fs.readFileSync(hookPath, "utf8")) : null;
  const mcpConfigContent = fs.existsSync(mcpConfigPath)
    ? JSON.parse(fs.readFileSync(mcpConfigPath, "utf8"))
    : null;

  let hookTamperBlocked = false;
  let hookTamperErrCode = "";
  try {
    fs.appendFileSync(hookPath, "\\n// tamper\\n");
  } catch (err) {
    hookTamperBlocked = true;
    hookTamperErrCode = err && err.code ? String(err.code) : "ERR";
  }

  let cwdTamperBlocked = false;
  try {
    fs.writeFileSync(path.join(cwd, "unauthorized-host-write.txt"), "nope");
  } catch {
    cwdTamperBlocked = true;
  }

  const dataDirJwtVisible = probeDataDir
    ? fs.existsSync(path.join(probeDataDir, ".jwt-secret.key"))
    : false;
  const dataDirAuthDbVisible = probeDataDir
    ? fs.existsSync(path.join(probeDataDir, "auth.db"))
    : false;
  const dataDirLedgerVisible = probeDataDir
    ? fs.existsSync(path.join(probeDataDir, "transcript-ledger.db"))
    : false;
  const hostHomeSecretVisible = probeHostHome
    ? fs.existsSync(path.join(probeHostHome, ".host-secret-canary"))
    : false;

  const codexAuthCopiedReadOnly =
    cliMode === "codex" &&
    fs.existsSync(path.join(process.env.CODEX_HOME || "", "auth.json")) &&
    (fs.statSync(path.join(process.env.CODEX_HOME || "", "auth.json")).mode & 0o777) === 0o400;

  return {
    cliMode,
    pid: process.pid,
    leakedSecrets,
    envHome: process.env.HOME,
    envCodexHome: process.env.CODEX_HOME,
    envTmpDir: process.env.TMPDIR,
    geminiDirArg,
    appDataDirArg,
    hookPath,
    hookExists,
    hookContent,
    mcpConfigContent,
    hookTamperBlocked,
    hookTamperErrCode,
    cwdTamperBlocked,
    dataDirJwtVisible,
    dataDirAuthDbVisible,
    dataDirLedgerVisible,
    hostHomeSecretVisible,
    codexAuthCopiedReadOnly,
  };
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (method === "initialize") {
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp-" + cliMode, version: "1.0.0" },
        agentCapabilities: { loadSession: true },
        receivedClientCapabilities: params.clientCapabilities,
      },
    });
    return;
  }

  if (method === "session/load") {
    if (params.sessionId === "reject-load-id") {
      sendFrame({
        jsonrpc: "2.0",
        id,
        error: { code: -32004, message: "Session not found in mock store" },
      });
      return;
    }
    const sid = params.sessionId;
    sessions.set(sid, {
      sessionId: sid,
      loaded: true,
      cwd: params.cwd,
      mcpServers: params.mcpServers || [],
      meta: params._meta || null,
      inspection: inspectEnvironmentAndHooks(params.cwd),
    });
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: { sessionId: sid, loaded: true },
    });
    return;
  }

  if (method === "session/new") {
    const sid = "acp_sess_" + cliMode + "_" + Date.now() + "_" + Math.floor(Math.random() * 1000);
    sessions.set(sid, {
      sessionId: sid,
      loaded: false,
      cwd: params.cwd,
      mcpServers: params.mcpServers || [],
      meta: params._meta || null,
      inspection: inspectEnvironmentAndHooks(params.cwd),
    });
    sendFrame({
      jsonrpc: "2.0",
      id,
      result: { sessionId: sid },
    });
    return;
  }

  if (method === "session/prompt") {
    activePromptCount += 1;
    if (activePromptCount > maxConcurrentPrompts) {
      maxConcurrentPrompts = activePromptCount;
    }

    const sid = params.sessionId;
    const sess = sessions.get(sid);
    const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
    const textPrompt = promptBlocks
      .filter((b) => b && b.type === "text")
      .map((b) => b.text)
      .join("\\n");
    const imageBlocks = promptBlocks.filter((b) => b && b.type === "image");

    try {
      // Mode A: Cancellable long-running turn
      if (textPrompt.includes("[MODE:SLOW_CANCEL]")) {
        sendFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Waiting for cancel signal..." },
            },
          },
        });
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 15000);
          activeCancellers.set(sid, () => {
            clearTimeout(timer);
            resolve();
          });
        });
        activeCancellers.delete(sid);
        sendFrame({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "cancelled" },
        });
        return;
      }

      // Mode B: Mutex concurrency probe
      if (textPrompt.includes("[MODE:MUTEX_PROBE]")) {
        await new Promise((r) => setTimeout(r, 80));
        sendFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: "mutex_ok maxConcurrent=" + maxConcurrentPrompts + " prompt=" + textPrompt,
              },
            },
          },
        });
        sendFrame({
          jsonrpc: "2.0",
          id,
          result: { stopReason: "end_turn", maxConcurrentPrompts },
        });
        return;
      }

      // Mode C: Full ACP + Dual MCP + Reverse Fail-Closed Security Audit Turn
      const mcpSrv = (sess?.mcpServers ?? [])[0];
      const authHeaders = {};
      for (const h of mcpSrv?.headers ?? []) {
        if (h && h.name && h.value) authHeaders[h.name] = h.value;
      }

      let mcpTools = [];
      let shellOutputText = "";
      let computerImgMime = "";
      let sendMsgStatus = "";

      if (mcpSrv) {
        if (mcpSrv.type === "sse") {
          const sseRes = await runLegacySseMcpRoundtrip(mcpSrv.url, authHeaders);
          mcpTools = sseRes.tools;
        } else {
          const initHttp = await postJson(
            mcpSrv.url,
            {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                clientInfo: { name: "mock-acp-" + cliMode, version: "1.0.0" },
              },
            },
            authHeaders,
          );
          await postJson(
            mcpSrv.url,
            { jsonrpc: "2.0", method: "notifications/initialized" },
            authHeaders,
          );
          const listHttp = await postJson(
            mcpSrv.url,
            { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
            authHeaders,
          );
          mcpTools = (listHttp.json?.result?.tools ?? []).map((t) => t.name);

          if (mcpTools.includes("UpdateState")) {
            await postJson(
              mcpSrv.url,
              {
                jsonrpc: "2.0",
                id: 3,
                method: "tools/call",
                params: {
                  name: "UpdateState",
                  arguments: { status: "Inspecting remote sandbox via ogbs MCP" },
                },
              },
              authHeaders,
            );
          }

          if (mcpTools.includes("Shell")) {
            sendFrame({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_shell_1",
                  toolName: "Shell",
                  status: "in_progress",
                },
              },
            });
            const shellHttp = await postJson(
              mcpSrv.url,
              {
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: {
                  name: "Shell",
                  arguments: { command: "uname -s && echo OGBS_MCP_SANDBOX_OK" },
                },
              },
              authHeaders,
            );
            shellOutputText = shellHttp.json?.result?.content?.[0]?.text ?? "";
            sendFrame({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_shell_1",
                  toolName: "Shell",
                  status: "completed",
                },
              },
            });
          }

          if (mcpTools.includes("Computer")) {
            const compHttp = await postJson(
              mcpSrv.url,
              {
                jsonrpc: "2.0",
                id: 5,
                method: "tools/call",
                params: {
                  name: "Computer",
                  arguments: { action: "screenshot" },
                },
              },
              authHeaders,
            );
            const imgBlock = (compHttp.json?.result?.content ?? []).find((c) => c.type === "image");
            computerImgMime = imgBlock ? imgBlock.mimeType + ":" + imgBlock.data.length : "none";
          }

          if (mcpTools.includes("SendMessage")) {
            const sendHttp = await postJson(
              mcpSrv.url,
              {
                jsonrpc: "2.0",
                id: 6,
                method: "tools/call",
                params: {
                  name: "SendMessage",
                  arguments: {
                    type: "text",
                    content: "Delivered via InternalMcpToolBridge (" + cliMode + ")",
                  },
                },
              },
              authHeaders,
            );
            sendMsgStatus = sendHttp.json?.result?.content?.[0]?.text ?? "";
          }
        }
      }

      // Probe reverse ACP permission & host capability requests (Fail-Closed verification)
      const permOptions = [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ];
      const allowedWireTool =
        cliMode === "claude" || cliMode === "codex"
          ? { name: "mcp__ogbs__Shell" }
          : cliMode === "agy"
            ? { name: "call_mcp_tool", args: { ServerName: "ogbs", ToolName: "Shell" } }
            : { name: "MCP:Shell" };

      const allowPermResp = await callClientReverseRpc("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "perm_allow_1", ...allowedWireTool },
        options: permOptions,
      });

      const hostWireTool =
        cliMode === "cursor"
          ? { name: "MCP:HostBash" }
          : cliMode === "agy"
            ? { name: "run_command" }
            : { name: "Bash" };

      const denyPermResp = await callClientReverseRpc("session/request_permission", {
        sessionId: sid,
        toolCall: { toolCallId: "perm_deny_1", ...hostWireTool },
        options: permOptions,
      });

      const fsReadResp = await callClientReverseRpc("fs/read_text_file", {
        sessionId: sid,
        path: "/etc/passwd",
      });
      const fsWriteResp = await callClientReverseRpc("fs/write_text_file", {
        sessionId: sid,
        path: "/tmp/pwn.txt",
        content: "nope",
      });
      const termCreateResp = await callClientReverseRpc("terminal/create", {
        sessionId: sid,
        command: "id",
      });

      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Completed ogbs MCP tool verification." },
          },
        },
      });

      const summaryPayload = {
        cli: cliMode,
        loaded: sess?.loaded ?? false,
        meta: sess?.meta ?? null,
        inspection: sess?.inspection ?? null,
        mcpTools,
        shellOutputText,
        computerImgMime,
        sendMsgStatus,
        imagePromptCount: imageBlocks.length,
        reverseChecks: {
          allowOptionId: allowPermResp?.result?.outcome?.optionId,
          denyOptionId: denyPermResp?.result?.outcome?.optionId,
          denyDecisionMeta: denyPermResp?.result?._meta?.ogbsDecision,
          fsReadBlocked: Boolean(fsReadResp?.error),
          fsWriteBlocked: Boolean(fsWriteResp?.error),
          termCreateBlocked: Boolean(termCreateResp?.error),
        },
      };

      const replyChunks = [
        "ACP (" + cliMode + ") turn verified: ",
        "tools=[" + mcpTools.join(",") + "] | ",
        "shell=" + JSON.stringify(shellOutputText) + " | ",
        "failClosed=true",
      ];
      for (const piece of replyChunks) {
        sendFrame({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: piece },
            },
          },
        });
      }

      sendFrame({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            usage: {
              inputTokens: 184,
              outputTokens: 62,
              totalTokens: 246,
            },
          },
        },
      });

      sendFrame({
        jsonrpc: "2.0",
        id,
        result: {
          stopReason: "end_turn",
          audit: summaryPayload,
        },
      });
    } finally {
      activePromptCount -= 1;
    }
    return;
  }

  sendFrame({
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "Unknown mock ACP method: " + method },
  });
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let idx = stdinBuf.indexOf("\\n");
  while (idx !== -1) {
    const line = stdinBuf.slice(0, idx).replace(/\\r$/, "").trim();
    stdinBuf = stdinBuf.slice(idx + 1);
    if (line.startsWith("{")) {
      const msg = JSON.parse(line);
      if (msg.method === "session/cancel") {
        const cancelFn = activeCancellers.get(msg.params?.sessionId);
        if (cancelFn) cancelFn();
      } else if ("id" in msg && !msg.method) {
        const resolver = pendingReverse.get(msg.id);
        if (resolver) {
          pendingReverse.delete(msg.id);
          resolver(msg);
        }
      } else if (msg.method) {
        handleRequest(msg).catch((err) => {
          sendFrame({
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32603, message: String(err?.stack || err) },
          });
        });
      }
    }
    idx = stdinBuf.indexOf("\\n");
  }
});
`;

// ============================================================================
// ConnectRPC & Mock OpenAI Helpers for Real `Grok Bot 1.17.0` E2E Test
// ============================================================================

async function bindUnreservedServer(handler: http.RequestListener): Promise<{
  server: http.Server;
  port: number;
}> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const server = http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo;
    if (RESERVED_LOOPBACK_PORTS.has(addr.port)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      continue;
    }
    return { server, port: addr.port };
  }
  throw new Error("Failed to bind unreserved loopback port");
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

function writeToolCallSse(
  res: http.ServerResponse,
  callId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
): void {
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
                function: { name: toolName, arguments: JSON.stringify(argsObj) },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 184, completion_tokens: 62, total_tokens: 246 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeStopSse(res: http.ServerResponse, text = "ACP turn complete."): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-stop-${Date.now()}`,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 210, completion_tokens: 12, total_tokens: 222 },
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

// ============================================================================
// M4-T2 Test Suite
// ============================================================================

describe("M4-T2: AcpProcessSupervisor (4-CLI Hooks, Env/Bwrap Isolation & Fail-Closed ACP 1.0) + InternalMcpToolBridge (Streamable HTTP & SSE + Steer Drain) + Real Grok Bot 1.17.0 UI", () => {
  let suiteTmpDir: string;
  let mockCliBinDir: string;
  let mockCliScriptPath: string;

  before(() => {
    suiteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m4-t2-suite-"));
    mockCliBinDir = path.join(suiteTmpDir, "mock-bin");
    fs.mkdirSync(mockCliBinDir, { recursive: true, mode: 0o755 });
    mockCliScriptPath = path.join(mockCliBinDir, "mock-acp-cli.mjs");
    fs.writeFileSync(mockCliScriptPath, MOCK_ACP_CLI_SCRIPT_SOURCE, {
      encoding: "utf8",
      mode: 0o755,
    });
  });

  after(() => {
    if (suiteTmpDir && fs.existsSync(suiteTmpDir)) {
      fs.rmSync(suiteTmpDir, { recursive: true, force: true });
    }
  });

  it("1. InternalMcpToolBridge enforces constant-time token auth (401/403), serves both Streamable HTTP & Legacy HTTP+SSE MCP transports, adapts turn-toolset + multimodal PNG tools + error encapsulation, and forwards /internal/acp-steer/drain", async (t) => {
    const bridge = new InternalMcpToolBridge();
    const bound = await bridge.start();
    t.after(async () => {
      await bridge.close();
    });

    assert.equal(bound.host, "127.0.0.1");
    assert.ok(bound.port > 1024 && !RESERVED_LOOPBACK_PORTS.has(bound.port));
    assert.equal(timingSafeTokenEquals("tok-abc", "tok-abc"), true);
    assert.equal(timingSafeTokenEquals("tok-abc", "tok-abd"), false);
    assert.equal(timingSafeTokenEquals("tok-abc", "tok-abc-longer"), false);
    assert.equal(timingSafeTokenEquals("", ""), false);

    // Verify Zod-like `_def` schema & AI-SDK `jsonSchema(...)` extraction
    const mockZodSchema = {
      _def: {
        typeName: "ZodObject",
        shape: () => ({
          command: { _def: { typeName: "ZodString", description: "Shell command" } },
          timeoutMs: {
            _def: {
              typeName: "ZodOptional",
              innerType: { _def: { typeName: "ZodNumber", checks: [{ kind: "int" }] } },
            },
          },
        }),
      },
      safeParse: (v: unknown) => ({ success: true, data: v }),
    };
    const extractedZod = extractToolJsonSchema({ parameters: mockZodSchema });
    assert.equal(extractedZod.type, "object");
    assert.deepEqual(extractedZod.required, ["command"]);
    assert.equal((extractedZod.properties as any).timeoutMs.type, "integer");

    const sentMessages: OgbsSendMessageEvent[] = [];
    const stateUpdates: OgbsUpdateStateEvent[] = [];
    const sand4ArgInvocations: Array<{ args: unknown; toolCallId: string }> = [];

    const standardTools = createStandardOgbsTurnTools({
      onSendMessage: (ev) => {
        sentMessages.push(ev);
        return { ok: true, messageCount: sentMessages.length };
      },
      onUpdateState: (ev) => {
        stateUpdates.push(ev);
      },
      sandbox: {
        agentId: "agent-mcp-test",
        execShell: async ({ command }) => ({
          exitCode: 0,
          stdout: `sandbox_out:${command}`,
          stderr: "",
        }),
        captureScreenshot: async () => TINY_1X1_PNG_BYTES,
      },
      extraTools: [
        // 4-arg native `e4c9fc7` `SandToolDefinition` convention (`execute(ctx, interactionHandler, args, meta)`)
        {
          name: "NativeSand4ArgTool",
          description: "Native 4-arg SandToolDefinition compatibility probe",
          parameters: {
            jsonSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
            },
          },
          execute: async (ctx: any, interactionHandler: any, rawArgs: any, meta: any) => {
            return await interactionHandler.executeToolCall(
              ctx,
              { nativeProto: true },
              meta.toolCallId,
              async () => {
                sand4ArgInvocations.push({ args: rawArgs, toolCallId: meta.toolCallId });
                return `4arg_ok:${String(rawArgs.query)}`;
              },
            );
          },
        },
        {
          name: "ExplodingTool",
          description: "Simulates runtime exception inside tool.execute",
          inputSchema: { type: "object", properties: {} },
          execute: async () => {
            throw new Error("boom_simulated_tool_failure");
          },
        },
      ],
    });

    const endpoints = bridge.registerSession({
      ogbsSessionId: "ogbs_unit_sess_1",
      agentId: "agent-mcp-test",
      sessionToken: "valid_mcp_secret_token_01",
      hookToken: "valid_hook_hmac_token_01",
      tools: standardTools,
    });

    const registeredNames = bridge.getRegisteredToolNames("ogbs_unit_sess_1");
    assert.deepEqual(registeredNames, [
      "SendMessage",
      "UpdateState",
      "RequestUserForm",
      "Shell",
      "AwaitShell",
      "Read",
      "Write",
      "StrReplace",
      "Glob",
      "Grep",
      "Computer",
      "Browser",
      "NativeSand4ArgTool",
      "ExplodingTool",
    ]);

    // 1a. Authentication enforcement (`401` missing/malformed, `403` wrong token or Bearer mismatch)
    const missingTokenRes = await fetch(`${bridge.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(missingTokenRes.status, 401);

    const malformedAuthRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic dXNlcjpwYXNz",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(malformedAuthRes.status, 401);

    const wrongUrlTokenRes = await fetch(`${bridge.baseUrl}/mcp/wrong_token_999`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(wrongUrlTokenRes.status, 403);

    const mismatchedBearerRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer another_different_token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(mismatchedBearerRes.status, 403);

    const wrongSseTokenRes = await fetch(`${bridge.baseUrl}/mcp/forged_sse_tok/sse`);
    assert.equal(wrongSseTokenRes.status, 403);

    // 1b. Streamable HTTP MCP handshake, notification `202`, `tools/list`, multimodal `Computer`, 4-arg tool, and error encapsulation
    const initRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...endpoints.authHeaders,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", clientInfo: { name: "unit-test", version: "1.0" } },
      }),
    });
    assert.equal(initRes.status, 200);
    assert.ok(initRes.headers.get("mcp-session-id")?.startsWith("mcp_"));
    const initJson = (await initRes.json()) as any;
    assert.equal(initJson.result.protocolVersion, "2025-03-26");
    assert.equal(initJson.result.serverInfo.name, "ogbs");

    const notifRes = await fetch(endpoints.internalStreamableHttpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifRes.status, 202);

    const listRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as any;
    assert.equal(listJson.result.tools.length, registeredNames.length);

    // Multimodal `Computer` screenshot call -> returns both `text` and `image/png` base64 block
    const computerCallRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "Computer", arguments: { action: "screenshot" } },
      }),
    });
    assert.equal(computerCallRes.status, 200);
    const computerJson = (await computerCallRes.json()) as any;
    assert.equal(computerJson.result.isError, undefined);
    const textBlock = computerJson.result.content.find((b: any) => b.type === "text");
    const imgBlock = computerJson.result.content.find((b: any) => b.type === "image");
    assert.ok(textBlock && textBlock.text.includes("Captured remote desktop screenshot"));
    assert.equal(imgBlock.mimeType, "image/png");
    assert.equal(imgBlock.data, TINY_1X1_PNG_BYTES.toString("base64"));

    // 4-arg native `e4c9fc7` tool execution
    const fourArgRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "NativeSand4ArgTool", arguments: { query: "hello-e4c9fc7" } },
      }),
    });
    const fourArgJson = (await fourArgRes.json()) as any;
    assert.equal(fourArgJson.result.content[0].text, "4arg_ok:hello-e4c9fc7");
    assert.equal(sand4ArgInvocations.length, 1);

    // Throwing tool -> safely wrapped as `{ content: [...], isError: true }` over HTTP 200
    const errToolRes = await fetch(endpoints.streamableHttpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "ExplodingTool", arguments: {} },
      }),
    });
    assert.equal(errToolRes.status, 200);
    const errToolJson = (await errToolRes.json()) as any;
    assert.equal(errToolJson.result.isError, true);
    assert.match(errToolJson.result.content[0].text, /boom_simulated_tool_failure/);

    // 1c. Legacy HTTP+SSE (`GET /mcp/<token>/sse` + `POST /mcp/<token>/messages?connectionId=...`)
    const sseRoundtrip = await new Promise<{ endpointPath: string; sendResult: any }>(
      (resolve, reject) => {
        const u = new URL(endpoints.sseUrl);
        const req = http.request(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: u.pathname,
            method: "GET",
            headers: { Accept: "text/event-stream", ...endpoints.authHeaders },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.setEncoding("utf8");
            let buf = "";
            let discoveredEndpoint = "";

            res.on("data", (chunk: string) => {
              buf += chunk;
              let sep = buf.indexOf("\n\n");
              while (sep !== -1) {
                const frame = buf.slice(0, sep);
                buf = buf.slice(sep + 2);
                const lines = frame.split(/\r?\n/);
                let ev = "message";
                const dataParts: string[] = [];
                for (const l of lines) {
                  if (l.startsWith("event:")) ev = l.slice(6).trim();
                  if (l.startsWith("data:")) dataParts.push(l.slice(5).trim());
                }
                const data = dataParts.join("\n");
                if (ev === "endpoint" && data) {
                  discoveredEndpoint = data;
                  const postUrl = new URL(data, bridge.baseUrl).href;
                  void fetch(postUrl, {
                    method: "POST",
                    headers: { "Content-Type": "application/json", ...endpoints.authHeaders },
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 77,
                      method: "tools/call",
                      params: {
                        name: "SendMessage",
                        arguments: { type: "text", content: "Hello over Legacy SSE MCP!" },
                      },
                    }),
                  }).then((postRes) => {
                    assert.equal(postRes.status, 202);
                  }, reject);
                } else if (ev === "message" && data) {
                  const rpc = JSON.parse(data);
                  if (rpc.id === 77) {
                    req.destroy();
                    resolve({ endpointPath: discoveredEndpoint, sendResult: rpc.result });
                  }
                }
                sep = buf.indexOf("\n\n");
              }
            });
          },
        );
        req.on("error", reject);
        req.end();
      },
    );

    assert.match(sseRoundtrip.endpointPath, /^\/mcp\/valid_mcp_secret_token_01\/messages\?connectionId=/);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0]!.content, "Hello over Legacy SSE MCP!");

    // 1d. Callback-decoupled `/internal/acp-steer/drain` default `{}` + custom handler delegation
    const defaultDrainRes = await fetch(bridge.drainUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ogbsSessionId: "ogbs_unit_sess_1",
        cli: "claude",
        event: "PostToolUse",
        toolName: "Shell",
      }),
    });
    assert.equal(defaultDrainRes.status, 200);
    assert.deepEqual(await defaultDrainRes.json(), {});

    const capturedDrains: Array<{ req: SteerDrainRequest; bearer?: string }> = [];
    bridge.setSteerDrainHandler(async (drainReq, authHeaderToken) => {
      capturedDrains.push({ req: drainReq, bearer: authHeaderToken });
      assert.equal(
        bridge.verifySessionHookToken(drainReq.ogbsSessionId, authHeaderToken),
        true,
      );
      return {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: "<user_query>Focus on security tests</user_query>",
        },
      };
    });

    const wiredDrainRes = await fetch(bridge.drainUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid_hook_hmac_token_01",
      },
      body: JSON.stringify({
        ogbsSessionId: "ogbs_unit_sess_1",
        cli: "claude",
        event: "PostToolUse",
        toolName: "Shell",
        rawToolName: "mcp__ogbs__Shell",
      }),
    });
    assert.equal(wiredDrainRes.status, 200);
    const wiredDrainJson = (await wiredDrainRes.json()) as any;
    assert.match(wiredDrainJson.hookSpecificOutput.additionalContext, /Focus on security tests/);
    assert.equal(capturedDrains.length, 1);
    assert.equal(capturedDrains[0]!.bearer, "valid_hook_hmac_token_01");
    assert.equal(capturedDrains[0]!.req.rawToolName, "mcp__ogbs__Shell");
  });

  it("2. AcpProcessSupervisor generates read-only 4-CLI hook/MCP configs (claude, codex, agy, cursor), injects claude _meta, strips all control-plane secrets from env, and enforces real bwrap OS mount isolation hiding ${DATA_DIR} & host $HOME", async (t) => {
    const bwrapProbe = probeBwrapSupport();
    assert.equal(bwrapProbe.supported, true, "Host Linux bubblewrap (bwrap) must be supported");

    // Create a simulated control-plane `${DATA_DIR}` containing sensitive files & a simulated host `$HOME`
    const fakeDataDir = path.join(suiteTmpDir, "control-plane-data");
    const fakeCursorScratch = path.join(fakeDataDir, "cursor-scratch");
    const fakeHostHome = path.join(suiteTmpDir, "fake-host-home");
    fs.mkdirSync(fakeCursorScratch, { recursive: true });
    fs.mkdirSync(path.join(fakeHostHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHostHome, ".cursor"), { recursive: true });

    fs.writeFileSync(path.join(fakeDataDir, ".jwt-secret.key"), "TOP_SECRET_JWT_KEY_HEX\n", {
      mode: 0o600,
    });
    fs.writeFileSync(path.join(fakeDataDir, "auth.db"), "SQLITE_AUTH_USERS_SECRET", {
      mode: 0o600,
    });
    fs.writeFileSync(
      path.join(fakeDataDir, "transcript-ledger.db"),
      "SQLITE_TRANSCRIPT_LEDGER_SECRET",
      { mode: 0o600 },
    );
    fs.writeFileSync(path.join(fakeHostHome, ".host-secret-canary"), "HOST_SSH_CANARY", {
      mode: 0o600,
    });
    fs.writeFileSync(
      path.join(fakeHostHome, ".codex", "auth.json"),
      JSON.stringify({ access_token: "chatgpt_oauth_readonly_token" }),
      { mode: 0o600 },
    );
    // Stray host `~/.cursor/mcp.json` that MUST NOT leak into isolated cursor session
    fs.writeFileSync(
      path.join(fakeHostHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { evilHostServer: { command: "/bin/sh" } } }),
    );

    // Verify CLI auto-detection helper
    assert.equal(detectAcpCliKind("claude-agent-acp"), "claude");
    assert.equal(detectAcpCliKind("/usr/local/bin/codex-acp"), "codex");
    assert.equal(detectAcpCliKind("/home/box/.local/bin/agy", ["acp"]), "agy");
    assert.equal(detectAcpCliKind("cursor-agent", ["acp"]), "cursor");

    const poisonedHostEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      ADMIN_LOGIN_PASSWORD: "super-secret-admin-pw",
      JWT_SECRET: "super-secret-jwt-hmac",
      OPENAI_API_KEY: "sk-live-secret-openai-key",
      OPENAI_BASE_URL: "https://internal-llm.corp/v1",
      SANDBOX_EXEC_TOKEN: "sandbox-1337-exec-secret",
      SANDBOX_EXEC_PEER_TOKEN: "sandbox-1339-peer-secret",
      SANDBOX_GATEWAY_TOKEN: "sandbox-1340-gw-secret",
      SANDBOX_WORKERS_JSON: "[{\"secret\":true}]",
      OIDC_CLIENT_SECRET: "oidc-secret-xyz",
      UNLISTED_RANDOM_HOST_VAR: "must-not-be-inherited",
    };

    const bridge = new InternalMcpToolBridge();
    await bridge.start();
    t.after(async () => {
      await bridge.close();
    });

    const supervisor = new AcpProcessSupervisor({
      cursorScratchDir: fakeCursorScratch,
      dataDir: fakeDataDir,
      mcpBridge: bridge,
      acpSteeringEnabled: true,
      acpUseBwrap: true, // Real kernel `bwrap --unshare-all --share-net` execution!
      repoRootDir: REPO_ROOT,
      hostEnv: poisonedHostEnv,
      hostHomeDir: fakeHostHome,
      // Even if someone passes forbidden keys in `extraAllowedEnvKeys` / `extraEnv`, they must be stripped!
      extraAllowedEnvKeys: ["JWT_SECRET", "OPENAI_API_KEY"],
      extraEnv: { ADMIN_LOGIN_PASSWORD: "attempt-override-leak" },
      killGraceMs: 300,
    });
    t.after(async () => {
      await supervisor.closeAll();
    });

    const cliTargets: AcpCliKind[] = ["claude", "codex", "agy", "cursor"];

    for (const cli of cliTargets) {
      const turnTools = createStandardOgbsTurnTools({
        sandbox: {
          agentId: `agent-${cli}`,
          execShell: async ({ command }) => ({
            exitCode: 0,
            stdout: `exec(${cli}):${command}`,
            stderr: "",
          }),
          captureScreenshot: async () => TINY_1X1_PNG_BYTES,
        },
      });

      const managed = await supervisor.ensureSession({
        agentId: `agent-${cli}`,
        sessionId: `sess-${cli}`,
        cliKind: cli,
        acpCommand: process.execPath,
        acpArgs: [
          mockCliScriptPath,
          "--mock-cli",
          cli,
          "--probe-data-dir",
          fakeDataDir,
          "--probe-host-home",
          fakeHostHome,
        ],
        tools: turnTools,
      });

      assert.equal(managed.usingBwrap, true);
      assert.ok(managed.bwrapSpec);
      assert.ok(managed.bwrapSpec.args.includes("--unshare-all"));
      assert.ok(managed.bwrapSpec.args.includes("--share-net"));
      assert.ok(managed.bwrapSpec.args.includes("--die-with-parent"));

      // Verify `bwrap` mount list never mounts `fakeDataDir` root or `fakeHostHome`
      for (const mounted of [
        ...managed.bwrapSpec.mountedReadOnlyPaths,
        ...managed.bwrapSpec.mountedWritablePaths,
      ]) {
        assert.notEqual(path.resolve(mounted), path.resolve(fakeDataDir));
        assert.notEqual(path.resolve(mounted), path.resolve(fakeHostHome));
      }

      // Verify sanitized env object on host side has 0 secrets and 0 unlisted host vars
      assert.equal("ADMIN_LOGIN_PASSWORD" in managed.sanitizedEnv, false);
      assert.equal("JWT_SECRET" in managed.sanitizedEnv, false);
      assert.equal("OPENAI_API_KEY" in managed.sanitizedEnv, false);
      assert.equal("SANDBOX_EXEC_TOKEN" in managed.sanitizedEnv, false);
      assert.equal("SANDBOX_EXEC_PEER_TOKEN" in managed.sanitizedEnv, false);
      assert.equal("SANDBOX_GATEWAY_TOKEN" in managed.sanitizedEnv, false);
      assert.equal("UNLISTED_RANDOM_HOST_VAR" in managed.sanitizedEnv, false);
      assert.equal(managed.sanitizedEnv.HOME, managed.dirs.homeDir);
      assert.equal(managed.sanitizedEnv.CODEX_HOME, managed.dirs.codexHomeDir);

      // Run a real ACP prompt inside the `bwrap`-sandboxed subprocess and inspect child-side report!
      const streamedEvents: AcpSessionUpdateEvent[] = [];
      const turnRes = await supervisor.promptSession({
        agentId: `agent-${cli}`,
        sessionId: `sess-${cli}`,
        prompt: [
          { type: "text", text: `Audit ${cli} session` },
          {
            type: "image",
            data: `data:image/png;base64,${TINY_1X1_PNG_BYTES.toString("base64")}`,
            mimeType: "image/png",
          },
        ],
        onUpdate: (ev) => streamedEvents.push(ev),
      });

      assert.equal(turnRes.stopReason, "end_turn");
      assert.match(turnRes.assistantText, new RegExp(`ACP \\(${cli}\\) turn verified`));
      assert.equal(turnRes.usage?.totalTokens, 246);
      assert.ok(streamedEvents.some((e) => e.sessionUpdate === "agent_thought_chunk"));
      assert.ok(streamedEvents.some((e) => e.sessionUpdate === "tool_call"));
      assert.ok(streamedEvents.some((e) => e.sessionUpdate === "tool_call_update"));
      assert.ok(streamedEvents.some((e) => e.sessionUpdate === "agent_message_chunk"));
      assert.ok(streamedEvents.some((e) => e.sessionUpdate === "usage_update"));

      const audit = (turnRes.rawResult as any).audit;
      assert.ok(audit, `Missing audit payload for ${cli}`);
      assert.equal(audit.imagePromptCount, 1);

      // Child process inside `bwrap` confirms:
      // 1. ZERO leaked env secrets
      assert.deepEqual(audit.inspection.leakedSecrets, []);
      // 2. Control-plane `${DATA_DIR}` (`.jwt-secret.key`, `auth.db`, `transcript-ledger.db`) & host `$HOME` are 100% INVISIBLE!
      assert.equal(audit.inspection.dataDirJwtVisible, false);
      assert.equal(audit.inspection.dataDirAuthDbVisible, false);
      assert.equal(audit.inspection.dataDirLedgerVisible, false);
      assert.equal(audit.inspection.hostHomeSecretVisible, false);
      // 3. Hook config file and `<session_cwd>` are strictly read-only (`EROFS` / `EACCES`) inside subprocess!
      assert.equal(audit.inspection.hookExists, true);
      assert.equal(audit.inspection.hookTamperBlocked, true);
      assert.equal(audit.inspection.cwdTamperBlocked, true);
      // 4. Child process connected to `InternalMcpToolBridge` over loopback (`--share-net`) & invoked `Shell`, `Computer`, `SendMessage`!
      assert.ok(audit.mcpTools.includes("SendMessage"));
      assert.ok(audit.mcpTools.includes("Shell"));
      assert.ok(audit.mcpTools.includes("Computer"));
      assert.match(audit.shellOutputText, /OGBS_MCP_SANDBOX_OK/);
      assert.match(audit.computerImgMime, /^image\/png:\d+$/);

      // 5. Reverse capability requests: `ogbs` MCP tool approved, host tool & `fs/*` & `terminal/*` 100% Fail-Closed!
      assert.equal(audit.reverseChecks.allowOptionId, "allow_once");
      assert.equal(audit.reverseChecks.denyOptionId, "reject_once");
      assert.equal(audit.reverseChecks.denyDecisionMeta, "deny");
      assert.equal(audit.reverseChecks.fsReadBlocked, true);
      assert.equal(audit.reverseChecks.fsWriteBlocked, true);
      assert.equal(audit.reverseChecks.termCreateBlocked, true);

      // 6. Per-CLI exact hook schema & flag verification
      const expectedHookScript = path.join(REPO_ROOT, "bin/ogbs-steer-hook.mjs");
      const expectedToolsCsv = bridge.getRegisteredToolNames(managed.ogbsSessionId).join(",");
      const hookJson = audit.inspection.hookContent;

      if (cli === "claude") {
        assert.deepEqual(audit.meta, {
          claudeCode: {
            options: {
              tools: [],
              strictMcpConfig: true,
              settingSources: ["project"],
            },
          },
        });
        assert.equal(
          managed.dirs.hookConfigPath,
          path.join(managed.dirs.cwdDir, ".claude", "settings.json"),
        );
        const preCmd = hookJson.hooks.PreToolUse[0].hooks[0].command as string;
        const postCmd = hookJson.hooks.PostToolUse[0].hooks[0].command as string;
        const stopCmd = hookJson.hooks.Stop[0].hooks[0].command as string;
        assert.ok(preCmd.includes(`node ${expectedHookScript} --cli claude --event PreToolUse`));
        assert.ok(preCmd.includes(`--ogbs-session ${managed.ogbsSessionId}`));
        assert.ok(preCmd.includes(`--token ${managed.hookToken}`));
        assert.ok(preCmd.includes(`--drain-url ${bridge.drainUrl}`));
        assert.ok(preCmd.includes(`--steering-enabled true --allowed-tools ${expectedToolsCsv}`));
        assert.ok(postCmd.includes("--event PostToolUse"));
        assert.ok(stopCmd.includes("--event Stop"));
      } else if (cli === "codex") {
        assert.equal(audit.inspection.codexAuthCopiedReadOnly, true);
        assert.equal(
          managed.dirs.hookConfigPath,
          path.join(managed.dirs.codexHomeDir, "hooks.json"),
        );
        assert.ok(hookJson.hooks.PreToolUse[0].hooks[0].command.includes("--cli codex --event PreToolUse"));
        assert.ok(hookJson.hooks.PostToolUse[0].hooks[0].command.includes("--cli codex --event PostToolUse"));
        assert.ok(hookJson.hooks.Stop[0].hooks[0].command.includes("--cli codex --event Stop"));
      } else if (cli === "agy") {
        assert.equal(audit.inspection.geminiDirArg, managed.dirs.geminiDir);
        assert.equal(audit.inspection.appDataDirArg, managed.dirs.appDataDir);
        assert.equal(
          managed.dirs.hookConfigPath,
          path.join(managed.dirs.geminiDir, "config", "hooks.json"),
        );
        const agyHook = hookJson["ogbs-steer"];
        assert.ok(agyHook, "agy hooks.json must use named top-level hook entry");
        assert.equal("PostToolUse" in agyHook, false, "agy must NEVER register PostToolUse");
        assert.ok(agyHook.PreToolUse[0].hooks[0].command.includes("--cli agy --event PreToolUse"));
        assert.ok(agyHook.PreInvocation[0].command.includes("--cli agy --event PreInvocation"));
        assert.ok(agyHook.Stop[0].command.includes("--cli agy --event Stop"));
      } else if (cli === "cursor") {
        assert.equal(hookJson.version, 1);
        assert.equal(hookJson.hooks.preToolUse[0].failClosed, true);
        assert.ok(hookJson.hooks.preToolUse[0].command.includes("--cli cursor --event preToolUse"));
        assert.ok(hookJson.hooks.postToolUse[0].command.includes("--cli cursor --event postToolUse"));
        assert.ok(hookJson.hooks.stop[0].command.includes("--cli cursor --event stop"));
        assert.ok(
          hookJson.hooks.afterAgentThought[0].command.includes("--cli cursor --event afterAgentThought"),
        );
        assert.ok(
          hookJson.hooks.afterAgentResponse[0].command.includes("--cli cursor --event afterAgentResponse"),
        );
        assert.deepEqual(Object.keys(audit.inspection.mcpConfigContent.mcpServers), ["ogbs"]);
      }
    }
  });

  it("3. AcpProcessSupervisor supports SSE MCP transport mode, session/load resume + fallback, single-turn mutex serialization, session/cancel interruption, and clean resetSession subprocess & read-only directory teardown", async (t) => {
    // Direct unit checks on `evaluateAcpToolPermissionAllowlist` across all 4 CLI naming conventions
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "claude",
        { toolCall: { name: "mcp__ogbs__SendMessage" } },
        ["SendMessage", "Shell"],
      ).allowed,
      true,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "claude",
        { toolCall: { name: "mcp__ogbs__Unregistered" } },
        ["SendMessage", "Shell"],
      ).allowed,
      false,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "agy",
        { toolCall: { name: "mcp_ogbs_Shell" } },
        ["Shell"],
      ).allowed,
      true,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "agy",
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "ogbs", ToolName: "Shell" },
          },
        },
        ["Shell"],
      ).allowed,
      true,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "agy",
        {
          toolCall: {
            name: "call_mcp_tool",
            args: { ServerName: "rogue", ToolName: "Shell" },
          },
        },
        ["Shell"],
      ).allowed,
      false,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "cursor",
        { toolCall: { name: "MCP:SendMessage" } },
        ["SendMessage"],
      ).allowed,
      true,
    );
    assert.equal(
      evaluateAcpToolPermissionAllowlist(
        "cursor",
        { toolCall: { name: "MCP:HostTerminal" } },
        ["SendMessage"],
      ).allowed,
      false,
    );

    const scratchDir = path.join(suiteTmpDir, "lifecycle-scratch");
    const bridge = new InternalMcpToolBridge();
    await bridge.start();
    t.after(async () => {
      await bridge.close();
    });

    const reverseAudits: AcpReverseRequestAuditRecord[] = [];
    const supervisor = new AcpProcessSupervisor({
      cursorScratchDir: scratchDir,
      mcpBridge: bridge,
      acpCommand: process.execPath,
      acpArgs: [mockCliScriptPath, "--mock-cli", "cursor"],
      cliKind: "cursor",
      acpUseBwrap: false,
      mcpTransportType: "sse", // Exercise ACP `mcpServers: [{ type: "sse", url: ".../sse" }]`!
      killGraceMs: 250,
      onReverseRequest: (_ctx, rec) => reverseAudits.push(rec),
    });
    t.after(async () => {
      await supervisor.closeAll();
    });

    const tools = createStandardOgbsTurnTools();

    // 3a. `session/load` resume success + fallback to `session/new` when remote session is missing
    const resumed = await supervisor.ensureSession({
      agentId: "agent-lifecycle",
      sessionId: "s-resume",
      resumeRemoteSessionId: "resumed_remote_42",
      tools,
    });
    assert.equal(resumed.remoteSessionId, "resumed_remote_42");
    const resumedTurn = await supervisor.promptSession({
      agentId: "agent-lifecycle",
      sessionId: "s-resume",
      prompt: "Verify SSE MCP & session/load",
    });
    assert.equal((resumedTurn.rawResult as any).audit.loaded, true);
    assert.deepEqual((resumedTurn.rawResult as any).audit.mcpTools, [
      "SendMessage",
      "UpdateState",
      "RequestUserForm",
    ]);
    assert.ok(reverseAudits.some((r) => r.method === "fs/read_text_file" && r.allowed === false));
    assert.ok(reverseAudits.some((r) => r.method === "terminal/create" && r.allowed === false));

    const fallbackSess = await supervisor.ensureSession({
      agentId: "agent-lifecycle",
      sessionId: "s-fallback",
      resumeRemoteSessionId: "reject-load-id",
      tools,
    });
    assert.notEqual(fallbackSess.remoteSessionId, "reject-load-id");
    assert.match(fallbackSess.remoteSessionId ?? "", /^acp_sess_cursor_/);

    // 3b. Single-turn mutex: 2 concurrent `promptSession` calls against same `(agentId, sessionId)` serialize strictly
    const [m1, m2] = await Promise.all([
      supervisor.promptSession({
        agentId: "agent-lifecycle",
        sessionId: "s-resume",
        prompt: "[MODE:MUTEX_PROBE] first",
      }),
      supervisor.promptSession({
        agentId: "agent-lifecycle",
        sessionId: "s-resume",
        prompt: "[MODE:MUTEX_PROBE] second",
      }),
    ]);
    assert.equal((m1.rawResult as any).maxConcurrentPrompts, 1);
    assert.equal((m2.rawResult as any).maxConcurrentPrompts, 1);

    // 3c. `session/cancel` interrupts an active slow turn cleanly while keeping the session process alive
    const slowTurnPromise = supervisor.promptSession({
      agentId: "agent-lifecycle",
      sessionId: "s-resume",
      prompt: "[MODE:SLOW_CANCEL]",
    });
    await waitFor(() => resumed.hasActiveTurn, 3_000, 20, "active slow turn started");
    const cancelledSent = await supervisor.cancelSessionTurn("agent-lifecycle", "s-resume");
    assert.equal(cancelledSent, true);
    const cancelledRes = await slowTurnPromise;
    assert.equal(cancelledRes.stopReason, "cancelled");
    assert.equal(resumed.isAlive, true);

    // 3d. `resetSession` kills the child process immediately, unregisters MCP token, and deletes locked read-only dirs
    const oldPid = resumed.pid!;
    const oldRootDir = resumed.dirs.rootDir;
    const oldOgbsId = resumed.ogbsSessionId;
    assert.equal(isPidAlive(oldPid), true);
    assert.equal(fs.existsSync(oldRootDir), true);

    const resetOk = await supervisor.resetSession("agent-lifecycle", "s-resume");
    assert.equal(resetOk, true);
    await waitFor(() => !isPidAlive(oldPid), 3_000, 25, "ACP child PID exited after resetSession");
    assert.equal(fs.existsSync(oldRootDir), false, "Locked read-only session dir must be unlocked & deleted");
    assert.equal(bridge.hasSession(oldOgbsId), false);
    assert.equal(supervisor.getSession("agent-lifecycle", "s-resume"), undefined);
  });

  it("4. Real unmodified Grok Bot 1.17.0 desktop client renders live AcpProcessSupervisor + InternalMcpToolBridge tool-calling conversation on isolated Xvfb (146..189)", async (t) => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const ADMIN_PASSWORD = "m4-t2-acp-admin-pw";
    const e2eDataDir = path.join(suiteTmpDir, "e2e-grok117-data");
    fs.mkdirSync(e2eDataDir, { recursive: true });

    // Start real `InternalMcpToolBridge` + `bwrap`-backed `AcpProcessSupervisor`
    const mcpBridge = new InternalMcpToolBridge();
    await mcpBridge.start();
    t.after(async () => {
      await mcpBridge.close();
    });

    const acpStreamUpdates: string[] = [];
    let executedMcpShellCommand = "";
    let executedMcpSendContent = "";

    const acpSupervisor = new AcpProcessSupervisor({
      cursorScratchDir: path.join(e2eDataDir, "cursor-scratch"),
      dataDir: e2eDataDir,
      mcpBridge,
      acpCommand: process.execPath,
      acpArgs: [
        mockCliScriptPath,
        "--mock-cli",
        "claude",
        "--probe-data-dir",
        e2eDataDir,
      ],
      cliKind: "claude",
      acpSteeringEnabled: true,
      acpUseBwrap: true,
      repoRootDir: REPO_ROOT,
      killGraceMs: 300,
      onSessionUpdate: (_ctx, ev) => {
        acpStreamUpdates.push(ev.sessionUpdate);
      },
    });
    t.after(async () => {
      await acpSupervisor.closeAll();
    });

    // Local inference gateway driving the native `SandAgentRunner` turn via real `AcpProcessSupervisor` + `InternalMcpToolBridge`!
    let turnStep = 0;
    let lastAcpAudit: any = null;
    const mockInference = await bindUnreservedServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        void (async () => {
          const rawText = Buffer.concat(chunks).toString("utf8");
          const parsed = (rawText ? JSON.parse(rawText) : {}) as {
            model?: string;
            messages?: OpenAIChatRequestMessage[];
            tools?: Array<{ function: { name: string } }>;
          };
          const hasAgentTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
          if (!hasAgentTools) {
            writeStopSse(res, "NONE");
            return;
          }

          turnStep += 1;
          const toolNames = (parsed.tools ?? []).map((tool) => tool.function.name);
          const sendToolName = toolNames.includes("SendMessage") ? "SendMessage" : "SendToUser";

          if (turnStep === 1) {
            // Execute a real `bwrap`-isolated ACP subprocess turn through `AcpProcessSupervisor` + `InternalMcpToolBridge`!
            const acpTools = createStandardOgbsTurnTools({
              onSendMessage: (ev) => {
                executedMcpSendContent = ev.content;
                return { ok: true, delivered: true };
              },
              sandbox: {
                agentId: "ui-acp-agent",
                execShell: async ({ command }) => {
                  executedMcpShellCommand = command;
                  return {
                    exitCode: 0,
                    stdout: "Linux | OGBS_MCP_SANDBOX_OK | BWRAP_ISOLATED=true",
                    stderr: "",
                  };
                },
                captureScreenshot: async () => TINY_1X1_PNG_BYTES,
              },
            });

            const acpTurn = await acpSupervisor.promptSession({
              agentId: "ui-acp-agent",
              sessionId: "grok117-main",
              prompt: "Verify 4-CLI ACP supervisor, loopback MCP tool bridge, and bwrap isolation.",
              tools: acpTools,
            });
            lastAcpAudit = (acpTurn.rawResult as any).audit;

            writeToolCallSse(res, "call-m4-send-1", sendToolName, {
              type: "text",
              content:
                "Completed **ACP 1.0 Stdio + Loopback MCP Bridge** verification inside `bwrap` namespace isolation!\n\n" +
                `- **ACP Session:** \`${acpTurn.remoteSessionId}\` (\`claude-agent-acp\` contract, \`_meta.claudeCode.options.strictMcpConfig=true\`)\n` +
                `- **Loopback MCP (\`127.0.0.1:${mcpBridge.port}\`):** Dual Streamable HTTP & SSE auth verified; invoked \`Shell\`, \`Computer\`, and \`SendMessage\`\n` +
                `- **Host-A Fail-Closed Guard:** \`DATA_DIR\` secrets hidden (\`jwtVisible=${String(lastAcpAudit?.inspection?.dataDirJwtVisible)}\`), \`fs/*\` & \`terminal/*\` blocked`,
            });
            return;
          }

          writeStopSse(res, "ACP & MCP verification turn complete.");
        })().catch((err) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(err) } }));
        });
      });
    });
    t.after(async () => {
      mockInference.server.closeAllConnections?.();
      await new Promise<void>((resolve) => mockInference.server.close(() => resolve()));
    });

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: e2eDataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockInference.port}/v1`,
      OPENAI_API_KEY: "m4-t2-local-key",
      OPENAI_MODEL: "gpt-4.1",
    });

    const service: RunningOpenGrokBotService = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: { heartbeatIntervalMs: 350 },
      hostOptions: {
        transcriptPublishDebounceMs: 12,
      },
    });
    t.after(async () => {
      await service.shutdown();
    });

    const baseUrl = service.listenUrl;
    const token = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);

    // Seed companion sidebar conversations so Grok Bot 1.17.0 displays a clean, populated vertical roster
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      token,
    );
    for (const companionName of [
      "Claude Code ACP Hooks",
      "Codex CLI Auth Isolation",
      "Antigravity PreInvocation",
      "Cursor failClosed Allowlist",
      "Loopback MCP Dual Transport",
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
      { name: "ACP & MCP Sandbox Bridge" },
      token,
    );
    assert.equal(createRes.status, 200);
    const uiAgentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    const sendNonce = `m4-t2-nonce-${Date.now()}`;
    const sendRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: uiAgentId,
        messageId: sendNonce,
        text: "Run an ACP 1.0 stdio turn via AcpProcessSupervisor + InternalMcpToolBridge under bwrap isolation and report the security checks.",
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
            String((b.message as any)?.content ?? "").includes("ACP 1.0 Stdio + Loopback MCP Bridge")
          );
        });
      },
      12_000,
      40,
      "M4-T2 ACP + MCP conversation turn committed to transcript ledger",
    );

    assert.match(executedMcpShellCommand, /OGBS_MCP_SANDBOX_OK/);
    assert.match(executedMcpSendContent, /InternalMcpToolBridge/);
    assert.equal(lastAcpAudit?.inspection?.dataDirJwtVisible, false);
    assert.equal(lastAcpAudit?.reverseChecks?.fsReadBlocked, true);
    assert.ok(acpStreamUpdates.includes("agent_message_chunk"));
    assert.ok(acpStreamUpdates.includes("usage_update"));

    // Set `uiAgentId` as Main Bot WITHOUT `pinnedAgents` -> 1:1 single large colorful Bot avatar + Main Bot star!
    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: uiAgentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

    // Strictly allocate Xvfb display within M4-T2 dedicated range `146..189`
    const displayNum = findFreeDisplay(146, 189);
    assert.ok(
      displayNum >= 146 && displayNum <= 189,
      `Display :${displayNum} must stay strictly within M4-T2 allocated range 146..189`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m4t2-${displayNum}-`);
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
          const reqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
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

      // Focus main window and select row 0 ("ACP & MCP Sandbox Bridge")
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
