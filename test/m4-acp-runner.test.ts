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

import {
  AcpSandRunner,
  BaseSandRunnerAdapter,
  RoutingTurnExecutionProvider,
} from "../src/ogbs/acp/acp-sand-runner.ts";
import { SHORT_SAME_EPOCH_SKIP_NOTICE } from "../src/ogbs/acp/acp-steer-coordinator.ts";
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
import type {
  SandRunOptions,
  SandRunOutcome,
  SandRunPromptInput,
  SandSteerPrompt,
} from "../src/ported/e4c9fc7-core.cjs";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.4.0/m4-t3-grokbot-117-acp-runner.png",
);
const EXPECTED_PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire("./src/ported/e4c9fc7-core.cjs") as typeof PortedCoreNamespace;

const utf8Decoder = new TextDecoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 35,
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

async function callConnectJson(
  baseUrl: string,
  procedure: string,
  body: Record<string, unknown>,
  bearerToken: string,
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}/${procedure}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${bearerToken}`,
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
  return { status: res.status, data };
}

async function loginPkceOwner(baseUrl: string, password: string): Promise<string> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const uuid = crypto.randomUUID();

  const getLogin = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(getLogin.status, 200);

  const approve = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      uuid,
      challenge,
      password,
      action: "approve",
    }),
  });
  assert.equal(approve.status, 200);

  const poll = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(poll.status, 200);
  const tokens = (await poll.json()) as { accessToken: string };
  assert.ok(tokens.accessToken && tokens.accessToken.length > 16);
  return tokens.accessToken;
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
  readonly raw: any;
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
  const reqBytes = new ReqType(normalizedReq as any).toBinary();
  const envelope = Buffer.alloc(5 + reqBytes.byteLength);
  envelope[0] = 0;
  envelope.writeUInt32BE(reqBytes.byteLength, 1);
  envelope.set(reqBytes, 5);

  const abortController = new AbortController();
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: envelope,
    signal: abortController.signal,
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
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        for (const env of decoder.push(value)) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) {
            continue;
          }
          const payload =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data)
              : env.data;
          const decoded = FrameType.fromBinary(payload) as any;
          const caseName = String(decoded?.frame?.case ?? "unknown");
          const val = decoded?.frame?.value;
          const entries: DecodedWatchEntry[] =
            caseName === "rows" && val
              ? (val.entries ?? []).map((e: any) => {
                  let bodyJson: Record<string, unknown> | null = null;
                  if (e.body instanceof Uint8Array && e.body.byteLength > 0) {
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
                })
              : [];
          frames.push({
            caseName,
            entries,
            raw: val,
          });
        }
      }
    } catch {
      // Closed cleanly on test teardown
    }
  })();

  return {
    frames,
    close: async () => {
      abortController.abort();
      try {
        await reader.cancel();
      } catch {}
      await pump;
    },
  };
}

// ============================================================================
// Real Stdio ACP 1.0 + Real `ogbs-steer-hook.mjs` + Real HTTP MCP Mock CLI
// ============================================================================

const REALISTIC_ACP_RUNNER_CLI_SCRIPT = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const sessions = new Map();
const activeTurnControllers = new Map();

function sendJsonRpc(frame) {
  process.stdout.write(JSON.stringify(frame) + "\\n");
}

function sendSessionUpdate(sessionId, update) {
  sendJsonRpc({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update,
    },
  });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function callMcpRpc(mcpServer, method, params) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  for (const h of mcpServer.headers || []) {
    if (h && h.name && h.value) {
      headers[h.name] = h.value;
    }
  }
  const res = await fetch(mcpServer.url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "mcp_" + Date.now() + "_" + Math.random().toString(16).slice(2),
      method,
      params,
    }),
  });
  const json = await res.json();
  return json;
}

/**
 * Executes the REAL hook command written into <session_cwd>/.claude/settings.json by AcpProcessSupervisor!
 */
function runConfiguredClaudeHook(cwd, eventName, stdinPayload) {
  const settingsPath = path.join(cwd, ".claude", "settings.json");
  if (!fs.existsSync(settingsPath)) {
    return {};
  }
  const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  const groups = parsed?.hooks?.[eventName];
  if (!Array.isArray(groups) || groups.length === 0) {
    return {};
  }
  const commandStr = groups[0]?.hooks?.[0]?.command;
  if (!commandStr) {
    return {};
  }
  const proc = spawnSync("/bin/sh", ["-c", commandStr], {
    cwd,
    input: JSON.stringify(stdinPayload),
    encoding: "utf8",
    timeout: 10_000,
  });
  const out = (proc.stdout || "").trim();
  if (!out) {
    return {};
  }
  return JSON.parse(out);
}

async function handlePromptTurn(rpcId, params) {
  const sessionId = String(params.sessionId || "");
  const sess = sessions.get(sessionId);
  if (!sess) {
    sendJsonRpc({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32602, message: "Unknown sessionId: " + sessionId },
    });
    return;
  }

  const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
  const promptText = promptBlocks
    .map((b) => (b && typeof b.text === "string" ? b.text : ""))
    .join("\\n");

  const abortController = new AbortController();
  activeTurnControllers.set(sessionId, abortController);
  const { signal } = abortController;

  try {
    // 1. Bare "NONE" control response scenario (Test 2 ghost-bubble guard)
    if (promptText.includes("[SCENARIO:BARE_NONE]")) {
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "NO" },
      });
      await sleep(15, signal);
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "NE" },
      });
      await sleep(15, signal);
      await callMcpRpc(sess.mcpServer, "tools/call", {
        name: "SendMessage",
        arguments: {
          content: "Clean reply without NONE ghost bubble.",
        },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        usage: { inputTokens: 42, outputTokens: 12 },
      });
      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // 2. Explicit SendMessage + identical trailing agent_message_chunk scenario (Test 2 deduplication)
    if (promptText.includes("[SCENARIO:SEND_AND_DUPLICATE_CHUNK]")) {
      sendSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc_send_1",
        title: "mcp__ogbs__SendMessage",
        status: "pending",
      });
      await callMcpRpc(sess.mcpServer, "tools/call", {
        name: "UpdateState",
        arguments: { status: "Delivering verified report", detail: "MCP SendMessage" },
      });
      await callMcpRpc(sess.mcpServer, "tools/call", {
        name: "SendMessage",
        arguments: {
          content: "Delivered once via SendMessage MCP tool (zero duplicate bubbles).",
        },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc_send_1",
        title: "mcp__ogbs__SendMessage",
        status: "completed",
      });
      // Emit identical trailing chunks that would cause double bubbles if not deduplicated!
      for (const delta of [
        "Delivered once ",
        "via SendMessage MCP tool ",
        "(zero duplicate bubbles).",
      ]) {
        await sleep(18, signal);
        sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta },
        });
      }
      sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        usage: { inputTokens: 64, outputTokens: 28 },
      });
      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // 3. Multi-Bot Room Silent Member scenario (Test 3)
    if (promptText.includes("[SCENARIO:GROUP_SILENT_PASS]") || (promptText.includes("SilentBot") && !promptText.includes("SPEAK_NOW"))) {
      // Simulate PreToolUse activity on an allowed sandbox tool first so Signal #4 step_epoch advancement on raw group chunks is verified!
      runConfiguredClaudeHook(sess.cwd, "PreToolUse", {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ogbs__Read",
        tool_input: { path: "/workspace/README.md" },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking room context; peer can handle this." },
      });
      await sleep(15, signal);
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Thinking... NO_REPLY" },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        usage: { inputTokens: 80, outputTokens: 9 },
      });
      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // 4. Multi-Bot Room Speaking Member scenario (Test 3)
    if (promptText.includes("[SCENARIO:GROUP_SPEAK_ONCE]") || promptText.includes("SPEAK_NOW")) {
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Internal scratchpad rationale that must NEVER hit room ledger... NO_REPLY." },
      });
      await sleep(15, signal);
      await callMcpRpc(sess.mcpServer, "tools/call", {
        name: "SendMessage",
        arguments: {
          content: "Public room update from SpeakerBot via SendMessage!",
        },
      });
      sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        usage: { inputTokens: 95, outputTokens: 24 },
      });
      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // 5. Mid-Turn Real Hook Steer scenario (Test 4A & Test 5 UI)
    if (promptText.includes("[SCENARIO:MID_TURN_HOOK_STEER]")) {
      const markerFile = (promptText.match(/MARKER_FILE=([^\\s\\]]+)/) || [])[1] || "";

      // Step 1: Run allowed fast read-only PreToolUse hook & stream opening progress
      const preReadOut = runConfiguredClaudeHook(sess.cwd, "PreToolUse", {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ogbs__Read",
        tool_input: { path: "/workspace/deploy.yaml" },
      });
      assertHookAllowed(preReadOut);

      sendSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc_read_cfg",
        title: "mcp__ogbs__Read",
        status: "completed",
      });

      if (markerFile) {
        fs.writeFileSync(markerFile, JSON.stringify({ pid: process.pid, stage: "ready_for_steer" }), "utf8");
      }

      // Wait up to 3.5s for caller test to dispatch mid-turn SendGrokBotUserMessage steer
      const waitFile = markerFile ? markerFile + ".steered" : "";
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && !signal.aborted) {
        if (waitFile && fs.existsSync(waitFile)) {
          break;
        }
        await sleep(30, signal);
      }

      if (signal.aborted) {
        sendJsonRpc({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "cancelled" } });
        return;
      }

      // Step 2: Model attempts two parallel mutating tools in the same LLM step (Shell + Write)!
      // Both invoke REAL bin/ogbs-steer-hook.mjs -> /internal/acp-steer/drain -> AcpSteerCoordinator!
      const preShellOut = runConfiguredClaudeHook(sess.cwd, "PreToolUse", {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ogbs__Shell",
        tool_input: { command: "deploy --target prod-us-east-1" },
      });
      const preWriteOut = runConfiguredClaudeHook(sess.cwd, "PreToolUse", {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ogbs__Write",
        tool_input: { path: "/workspace/prod.lock", content: "locked" },
      });

      const shellDecision = preShellOut?.hookSpecificOutput?.permissionDecision || "allow";
      const shellReason = preShellOut?.hookSpecificOutput?.permissionDecisionReason || "";
      const writeDecision = preWriteOut?.hookSpecificOutput?.permissionDecision || "allow";
      const writeReason = preWriteOut?.hookSpecificOutput?.permissionDecisionReason || "";

      if (markerFile) {
        fs.writeFileSync(
          markerFile + ".hooks.json",
          JSON.stringify({
            pid: process.pid,
            shellDecision,
            shellReason,
            writeDecision,
            writeReason,
          }),
          "utf8",
        );
      }

      // Step 3: Next LLM inference step emits usage_update (Signal #2) + brief text ack (Signal #4)
      sendSessionUpdate(sessionId, {
        sessionUpdate: "usage_update",
        usage: { inputTokens: 140, outputTokens: 36 },
      });

      const extractedSteer =
        (shellReason.match(/<user_query>\\s*([\\s\\S]*?)\\s*<\\/user_query>/) || [])[1]?.trim() ||
        "updated user instruction";

      const replyChunks = [
        "Steer received in-turn (PID " + process.pid + ", prod Shell skipped): ",
        "Switched target per your update — " + extractedSteer,
      ];
      for (const ch of replyChunks) {
        await sleep(25, signal);
        sendSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ch },
        });
      }

      // Verify after step_epoch advanced, a subsequent mutating tool is now ALLOWED!
      const postEpochShellOut = runConfiguredClaudeHook(sess.cwd, "PreToolUse", {
        hook_event_name: "PreToolUse",
        tool_name: "mcp__ogbs__Shell",
        tool_input: { command: "deploy --target staging-eu-west-1" },
      });
      if (markerFile) {
        fs.writeFileSync(
          markerFile + ".post_epoch.json",
          JSON.stringify({
            postEpochDecision: postEpochShellOut?.hookSpecificOutput?.permissionDecision || "allow",
          }),
          "utf8",
        );
      }

      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: "end_turn" },
      });
      return;
    }

    // 6. Long-running interruptible turn scenario (Test 4B)
    if (promptText.includes("[SCENARIO:LONG_INTERRUPTIBLE_TURN]")) {
      const markerFile = (promptText.match(/MARKER_FILE=([^\\s\\]]+)/) || [])[1] || "";
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Starting long indexing task..." },
      });
      if (markerFile) {
        fs.writeFileSync(markerFile, JSON.stringify({ pid: process.pid, started: true }), "utf8");
      }
      await sleep(15_000, signal);
      sendJsonRpc({
        jsonrpc: "2.0",
        id: rpcId,
        result: { stopReason: signal.aborted ? "cancelled" : "end_turn" },
      });
      return;
    }

    // 7. Default 1:1 token-by-token streaming ACP reply (Test 1, Test 2A, Test 4C, Test 5 UI)
    const chunks = [
      "ACP SandRunner v0.4.0 reply (PID " + process.pid + "): ",
      "streamed live via agent_message_chunk ",
      "for prompt -> ",
      promptText.slice(0, 96),
    ];
    for (const piece of chunks) {
      if (signal.aborted) {
        sendJsonRpc({ jsonrpc: "2.0", id: rpcId, result: { stopReason: "cancelled" } });
        return;
      }
      sendSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: piece },
      });
      await sleep(22, signal);
    }
    sendSessionUpdate(sessionId, {
      sessionUpdate: "usage_update",
      usage: { inputTokens: 35, outputTokens: 28 },
    });
    sendJsonRpc({
      jsonrpc: "2.0",
      id: rpcId,
      result: { stopReason: "end_turn" },
    });
  } finally {
    if (activeTurnControllers.get(sessionId) === abortController) {
      activeTurnControllers.delete(sessionId);
    }
  }
}

function assertHookAllowed(hookOut) {
  const dec = hookOut?.hookSpecificOutput?.permissionDecision;
  if (dec === "deny") {
    throw new Error("Unexpected PreToolUse deny: " + JSON.stringify(hookOut));
  }
}

let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  let nl;
  while ((nl = stdinBuf.indexOf("\\n")) !== -1) {
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }

    if (msg.method === "initialize") {
      sendJsonRpc({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "claude-agent-acp-mock", version: "0.4.0" },
          capabilities: { loadSession: true },
        },
      });
      continue;
    }

    if (msg.method === "session/new" || msg.method === "session/load") {
      const sid =
        typeof msg.params?.sessionId === "string" && msg.params.sessionId
          ? msg.params.sessionId
          : "acp_remote_" + process.pid + "_" + (sessions.size + 1);
      const mcpServers = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers : [];
      const ogbsServer = mcpServers.find((s) => s && s.name === "ogbs") || mcpServers[0];
      sessions.set(sid, {
        sessionId: sid,
        cwd: msg.params?.cwd || process.cwd(),
        mcpServer: ogbsServer,
      });
      sendJsonRpc({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: sid },
      });
      continue;
    }

    if (msg.method === "session/cancel") {
      const sid = String(msg.params?.sessionId || "");
      const ctrl = activeTurnControllers.get(sid);
      if (ctrl) {
        ctrl.abort();
      }
      continue;
    }

    if (msg.method === "session/prompt") {
      void handlePromptTurn(msg.id, msg.params || {});
      continue;
    }
  }
});
`;

class DummyConcreteSandRunner extends BaseSandRunnerAdapter {
  public lastAutomationArgs: Record<string, unknown> | undefined;

  override async run(
    prompt: SandRunPromptInput,
    runOpts?: SandRunOptions,
  ): Promise<SandRunOutcome> {
    this.lastAutomationArgs = { prompt, ...(runOpts ?? {}) };
    return {
      status: "completed",
      text: typeof prompt === "string" ? prompt : "",
      sentMessageCount: 1,
      reacted: false,
      aborted: false,
    };
  }

  override steer(_prompt: SandSteerPrompt, _options?: Record<string, unknown>): boolean {
    return true;
  }

  override interrupt(_reason: string): boolean {
    return false;
  }
}

describe("Milestone 4 Wave 2 (M4-T3): 45+ Method AcpSandRunner, Single-Bind RoutingTurnExecutionProvider & Real Grok Bot 1.17.0 E2E", () => {
  const ADMIN_PASSWORD = "m4-t3-admin-secret";
  let tmpRoot = "";
  let mockAcpBinPath = "";
  let mockOpenAiServer: http.Server | undefined;
  let mockOpenAiUrl = "";
  let openAiCallCount = 0;

  let service: RunningOpenGrokBotService;
  let baseUrl = "";
  let token = "";

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m4-t3-"));
    mockAcpBinPath = path.join(tmpRoot, "claude-agent-acp-mock.mjs");
    fs.writeFileSync(mockAcpBinPath, REALISTIC_ACP_RUNNER_CLI_SCRIPT, {
      encoding: "utf8",
      mode: 0o755,
    });

    // Local Path A mock OpenAI SSE server so Test 1 proves Path A & Path B coexist in-process!
    mockOpenAiServer = http.createServer(async (req, res) => {
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        openAiCallCount += 1;
        let rawBody = "";
        for await (const chunk of req) {
          rawBody += chunk.toString("utf8");
        }
        const parsed = JSON.parse(rawBody || "{}") as {
          messages?: Array<{ role?: string }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        const advertisedNames = (parsed.tools ?? []).map((t) => t.function?.name ?? "");
        const hasToolResult = (parsed.messages ?? []).some((m) => m.role === "tool");
        const sendToolName = advertisedNames.includes("SendMessage")
          ? "SendMessage"
          : advertisedNames.includes("SendToUser")
            ? "SendToUser"
            : "";

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });

        if (!sendToolName || hasToolResult) {
          // Post-tool turn completion or background memory extraction (`skipLabeling: true` -> "NONE")
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-m4t3-bg",
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: hasToolResult ? "" : "NONE" },
                  finish_reason: "stop",
                },
              ],
            })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }

        const toolArgs = JSON.stringify({
          message: {
            type: "text",
            content: "Path A OpenAIChatPromptExecutor reply in dual-stack SandHost!",
          },
        });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-m4t3-patha",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_path_a_send_1",
                      type: "function",
                      function: { name: sendToolName, arguments: toolArgs },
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
            id: "chatcmpl-m4t3-patha",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => {
      mockOpenAiServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const openAiPort = (mockOpenAiServer.address() as AddressInfo).port;
    mockOpenAiUrl = `http://127.0.0.1:${openAiPort}/v1`;

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "acp-primary-data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      INFERENCE_PROVIDER: "acp",
      OPENAI_BASE_URL: mockOpenAiUrl,
      OPENAI_API_KEY: "sk-m4-t3-dual-stack",
      OPENAI_MODEL: "gpt-4.1",
      ACP_COMMAND: process.execPath,
      ACP_ARGS: mockAcpBinPath,
      ACP_STEERING_ENABLED: "true",
      ACP_USE_BWRAP: "false",
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: { heartbeatIntervalMs: 350 },
      hostOptions: {
        transcriptPublishDebounceMs: 12,
      },
    });
    // Mount simulated remote :1337 sandbox adapter so ACP sessions dynamically register Shell/Read/Write/StrReplace/Glob/Grep/Computer
    service.routingTurnExecutionProvider.setSandboxTargetResolver((agentId) => ({
      agentId,
      execShell: async (args) => ({ stdout: `box-exec:${args.command}`, exitCode: 0 }),
      box: {
        ensureReady: async () => ({ resourceAccessor: {} as any }),
        downloadFile: async (_ctx, _id, boxPath) => Buffer.from(`contents of ${boxPath}`, "utf8"),
        uploadFile: async () => {},
      },
    }));
    baseUrl = service.listenUrl;
    token = await loginPkceOwner(baseUrl, ADMIN_PASSWORD);
  });

  after(async () => {
    try {
      await service?.shutdown();
    } catch {}
    if (mockOpenAiServer) {
      mockOpenAiServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAiServer!.close(() => resolve()));
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    // Unref e4c9fc7-core.cjs module-singleton Piscina minThreads MessagePort handles so node --test exits immediately
    for (const handle of (process as any)._getActiveHandles?.() ?? []) {
      if (handle?.constructor?.name === "MessagePort" && typeof handle.unref === "function") {
        handle.unref();
      }
    }
  });

  it("1. verifies 45+ method BaseSandRunnerAdapter/AcpSandRunner lifecycle contract on real RunnerRegistry and Path A + Path B dual-stack RoutingTurnExecutionProvider", async () => {
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { version: string; ok: boolean };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, "0.5.1");
    assert.equal(EXPECTED_PKG_VERSION, "0.5.1");

    // 1A. Verify single-bind TurnExecutionRegistry invariant (`bindExecutor` called once by SandHost)
    const turnExecRegistry = service.host.extensions.api(portedCore.HostExtensions.TurnExecution);
    assert.equal(turnExecRegistry.canExecute, true);
    assert.equal(await turnExecRegistry.isRunReady(), true);
    assert.throws(
      () => turnExecRegistry.bindExecutor(service.routingTurnExecutionProvider),
      /already bound/i,
      "TurnExecutionRegistry must stay single-bound via RoutingTurnExecutionProvider",
    );
    assert.ok(service.routingTurnExecutionProvider instanceof RoutingTurnExecutionProvider);

    // 1B. Verify EVERY ONE of the 45+ methods on BaseSandRunnerAdapter & AcpSandRunner against real RunnerRegistry
    const dummy = new DummyConcreteSandRunner();
    const required45PlusMethods = [
      "requestPauseForUpgrade",
      "cancelPauseForUpgrade",
      "isPausingForUpgrade",
      "setBackgroundSubagentHandler",
      "setBackgroundSubagentDispatchHandler",
      "setSubagentStallHandler",
      "setComputerUseUsageHandler",
      "setSubagentEventHandler",
      "setPersistedCheckpointHandler",
      "setAsyncTasksEventHandler",
      "setBackgroundShellHandler",
      "setPendingWakeArmedHandler",
      "setPendingWakeDisarmedHandler",
      "setTurnAwaitHandler",
      "setFirstTokenHandler",
      "setSendDispatchHandler",
      "setTurnRetryHandler",
      "setToolCallDiagnosticHandler",
      "setAgentStore",
      "setMemoryStore",
      "setUserMemory",
      "setMemorySnapshotStore",
      "setProfilePromptSnapshotStore",
      "setEpisodeProgress",
      "setAutomationStore",
      "setSkillStore",
      "setChannelStore",
      "setAttachmentIngestor",
      "setImagePersister",
      "setMediaBytesPersister",
      "setAgentIdProvider",
      "reset",
      "getTranscriptPath",
      "wouldRecoverViaPrepend",
      "getObservedToolCallCount",
      "getObservedToolCallNames",
      "getActivitySnapshot",
      "hasRunningBackgroundShellWork",
      "hasRunningSubagents",
      "hasRunningBackgroundWork",
      "drainNavigationAudit",
      "drainBackgroundSubagents",
      "drainBackgroundWork",
      "abortBackgroundWork",
      "cancelBackgroundShellRewatches",
      "getPendingShellRewatchIds",
      "getPendingCloudAgentWatchBcIds",
      "watchCloudAgent",
      "watchBackgroundShell",
      "hasSubagent",
      "listSubagents",
      "listRunningSubagents",
      "listAsyncTasks",
      "getSubagentOutline",
      "beginAutoReviewUserMessageEpoch",
      "expireAutoReviewApprovals",
      "resolveAutoReviewApproval",
      "enqueueAutomationCompletion",
      "interruptAll",
      "runAutomationAsSubagent",
      "run",
      "steer",
      "interrupt",
    ] as const;

    assert.ok(
      required45PlusMethods.length >= 60,
      `Expected >= 45 lifecycle methods, verified ${required45PlusMethods.length}`,
    );
    for (const methodName of required45PlusMethods) {
      assert.equal(
        typeof (dummy as unknown as Record<string, unknown>)[methodName],
        "function",
        `BaseSandRunnerAdapter missing required method ${methodName}`,
      );
    }

    // Verify 3-arg `wouldRecoverViaPrepend` and single-object `runAutomationAsSubagent` signatures
    assert.equal(await dummy.wouldRecoverViaPrepend([{ id: "m1" }], "m2", "m1"), false);
    const autoRes = await dummy.runAutomationAsSubagent({
      subagentAgentId: "sub-auto-1",
      runUuid: "uuid-auto-1",
      prompt: "Run daily digest",
      automationId: "auto-1",
      automationName: "Daily Digest",
    });
    assert.equal(autoRes.status, "completed");
    assert.equal(dummy.lastAutomationArgs?.requestSource, "automation");
    assert.equal(dummy.lastAutomationArgs?.hidden, true);

    // Mount into real `TranscriptManager.runnerRegistry.wireRunnerLifecycle` + `attachRunner` setters!
    const createdPathA = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Path-A OpenAI Agent" },
      token,
    );
    assert.equal(createdPathA.status, 200);
    const pathAAgentId = String(createdPathA.data.agent.id);
    service.routingTurnExecutionProvider.setAgentRoute(pathAAgentId, "openai-chat");

    const createdPathB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Path-B ACP Agent" },
      token,
    );
    assert.equal(createdPathB.status, 200);
    const pathBAgentId = String(createdPathB.data.agent.id);
    // Notice: service.config.inferenceProvider === "acp", so Path B routes to AcpSandRunner by default!

    const tm = service.host.sandHost.transcript as any;
    const leaseB = await tm.sessions.leaseBackgroundSession(pathBAgentId);
    try {
      const acpRunner = tm.runnerRegistry.getRunner(leaseB.session);
      assert.ok(acpRunner instanceof AcpSandRunner);
      for (const methodName of required45PlusMethods) {
        assert.equal(
          typeof (acpRunner as unknown as Record<string, unknown>)[methodName],
          "function",
          `AcpSandRunner missing method ${methodName}`,
        );
      }
      // Exercise `wireRunnerLifecycle` again directly to confirm zero TypeError
      tm.runnerRegistry.wireRunnerLifecycle(acpRunner, leaseB.session, pathBAgentId);
    } finally {
      leaseB?.[Symbol.dispose]?.();
    }

    // 1C. Execute a turn on Path A AND a turn on Path B concurrently in the same SandHost!
    const openAiBefore = openAiCallCount;
    const sendA = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: pathAAgentId,
        messageId: `nonce-path-a-${crypto.randomUUID()}`,
        text: "Hello Path A OpenAI!",
      },
      token,
    );
    assert.equal(sendA.status, 200);

    const sendB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: pathBAgentId,
        messageId: `nonce-path-b-${crypto.randomUUID()}`,
        text: "Hello Path B ACP!",
      },
      token,
    );
    assert.equal(sendB.status, 200);

    await waitFor(async () => {
      const listA = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: pathAAgentId, limit: 20 },
        token,
      );
      const listB = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: pathBAgentId, limit: 20 },
        token,
      );
      const hasAReply = (listA.data.entries ?? []).some(
        (e: any) =>
          e.entryKind === "send-message" &&
          Buffer.from(e.body, "base64")
            .toString("utf8")
            .includes("Path A OpenAIChatPromptExecutor reply"),
      );
      const hasBReply = (listB.data.entries ?? []).some(
        (e: any) =>
          e.entryKind === "send-message" &&
          Buffer.from(e.body, "base64")
            .toString("utf8")
            .includes("ACP SandRunner v0.4.0 reply"),
      );
      return hasAReply && hasBReply;
    }, 15_000, 40, "Path A + Path B dual-stack replies");

    assert.ok(openAiCallCount > openAiBefore, "Path A agent must hit OpenAIChatPromptExecutor");
    assert.ok(
      service.acpSupervisor.getSession(pathBAgentId, "")?.isAlive,
      "Path B agent must spawn and retain live ManagedAcpSession",
    );
  });

  it("2. streams 1:1 ACP agent_message_chunk live (streaming:true -> false), executes SendMessage MCP tool, and deduplicates identical trailing chunks & NONE ghost bubbles", async () => {
    const created = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "1:1 Streaming & Dedupe Bot" },
      token,
    );
    assert.equal(created.status, 200);
    const agentId = String(created.data.agent.id);
    service.routingTurnExecutionProvider.setAgentRoute(agentId, {
      provider: "acp",
      cliKind: "claude",
    });

    const watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [
        {
          agentId,
          afterUpdatedSeq: 0n,
        },
      ],
      includeRoster: false,
      includeAgentStates: true,
    });

    try {
      await waitFor(() => watch.frames.length >= 1, 5_000, 30, "initial watch frame");

      // 2A. Turn 1: Pure `agent_message_chunk` token-by-token streaming (no explicit SendMessage)
      const send1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `nonce-stream-1-${crypto.randomUUID()}`,
          text: "Stream natural ACP text without calling SendMessage",
        },
        token,
      );
      assert.equal(send1.status, 200);

      await waitFor(
        () =>
          watch.frames.some((f) =>
            f.entries.some(
              (e) =>
                e.entryKind === "send-message" &&
                e.bodyJson?.streaming === false &&
                String((e.bodyJson?.message as any)?.content ?? "").includes(
                  "streamed live via agent_message_chunk",
                ),
            ),
          ),
        12_000,
        35,
        "Turn 1 settled streaming:false frame",
      );

      const streamedTurn1Bodies = watch.frames
        .flatMap((f) => f.entries)
        .filter((e) => e.entryKind === "send-message" && e.bodyJson !== null)
        .map((e) => ({
          seq: e.seq,
          entryId: e.entryId,
          parsed: e.bodyJson as Record<string, any>,
        }));

      const livePartials = streamedTurn1Bodies.filter((item) => item.parsed.streaming === true);
      const settledFinals = streamedTurn1Bodies.filter((item) => item.parsed.streaming === false);
      assert.ok(
        livePartials.length >= 1,
        "WatchGrokBotTranscripts must emit live streaming:true frames during agent_message_chunk streaming",
      );
      assert.equal(settledFinals.length, 1);
      assert.equal(
        livePartials[0]!.entryId,
        settledFinals[0]!.entryId,
        "Live streaming preview entryId must match durable SandAgentDb entryId",
      );
      assert.equal(
        livePartials[0]!.seq,
        settledFinals[0]!.seq,
        "Live streaming preview seq must settle in-place without orphan ledger rows",
      );

      // 2B. Turn 2: Explicit `SendMessage` MCP tool call followed by identical trailing `agent_message_chunk`
      const send2 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `nonce-dedupe-2-${crypto.randomUUID()}`,
          text: "Run [SCENARIO:SEND_AND_DUPLICATE_CHUNK] now",
        },
        token,
      );
      assert.equal(send2.status, 200);

      await waitFor(async () => {
        const state = service.watchHub.getAgentLiveState(agentId);
        const listed = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId, limit: 30 },
          token,
        );
        const hasDedupeMsg = (listed.data.entries ?? []).some(
          (e: any) =>
            e.entryKind === "send-message" &&
            Buffer.from(e.body, "base64")
              .toString("utf8")
              .includes("Delivered once via SendMessage MCP tool"),
        );
        return hasDedupeMsg && state?.isRunning === false;
      }, 12_000, 35, "Turn 2 SendMessage + trailing duplicate chunk completion");

      // 2C. Turn 3: Bare "NONE" chunks + SendMessage -> verify 0 "NONE" ghost bubbles!
      const send3 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId,
          messageId: `nonce-none-3-${crypto.randomUUID()}`,
          text: "Run [SCENARIO:BARE_NONE] check",
        },
        token,
      );
      assert.equal(send3.status, 200);

      await waitFor(async () => {
        const state = service.watchHub.getAgentLiveState(agentId);
        const listed = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId, limit: 40 },
          token,
        );
        const hasCleanMsg = (listed.data.entries ?? []).some(
          (e: any) =>
            e.entryKind === "send-message" &&
            Buffer.from(e.body, "base64")
              .toString("utf8")
              .includes("Clean reply without NONE ghost bubble."),
        );
        return hasCleanMsg && state?.isRunning === false;
      }, 12_000, 35, "Turn 3 NONE ghost-bubble check completion");

      const finalListed = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId, limit: 50 },
        token,
      );
      assert.equal(finalListed.status, 200);

      const sendEntries = (finalListed.data.entries ?? [])
        .filter((e: any) => e.entryKind === "send-message")
        .map((e: any) => JSON.parse(Buffer.from(e.body, "base64").toString("utf8")));

      const dedupeMatches = sendEntries.filter((b: any) =>
        String(b.message?.content ?? "").includes("Delivered once via SendMessage MCP tool"),
      );
      assert.equal(
        dedupeMatches.length,
        1,
        `Identical trailing agent_message_chunk after SendMessage must be deduplicated (got ${dedupeMatches.length})`,
      );

      const ghostNoneBubbles = sendEntries.filter(
        (b: any) => String(b.message?.content ?? "").trim().toUpperCase() === "NONE",
      );
      assert.equal(ghostNoneBubbles.length, 0, "Zero NONE ghost bubbles may exist in transcript ledger");

      const tm = service.host.sandHost.transcript as any;
      const runner = tm.runnerRegistry.runners.get(agentId) as AcpSandRunner;
      assert.ok(runner instanceof AcpSandRunner);
      assert.ok(runner.getObservedToolCallCount() >= 2);
      assert.ok(runner.getObservedToolCallNames().includes("SendMessage"));
    } finally {
      await watch.close();
    }
  });

  it("3. enforces strict multi-bot room silence on raw agent_message_chunk (SendMessage sole public channel) while still advancing AcpSteerCoordinator step_epoch", async () => {
    const silentRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "SilentBot" },
      token,
    );
    const speakerRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "SpeakerBot" },
      token,
    );
    assert.equal(silentRes.status, 200);
    assert.equal(speakerRes.status, 200);
    const silentBotId = String(silentRes.data.agent.id);
    const speakerBotId = String(speakerRes.data.agent.id);

    service.routingTurnExecutionProvider.setAgentRoute(silentBotId, {
      provider: "acp",
      cliKind: "claude",
    });
    service.routingTurnExecutionProvider.setAgentRoute(speakerBotId, {
      provider: "acp",
      cliKind: "claude",
    });

    // 3A. Direct `createGroupMemberRunner` verification: raw `"Thinking... NO_REPLY"` stays off-screen
    //     AND advances `AcpSteerCoordinator` `currentStepEpoch` (Signal #4)!
    const tm = service.host.sandHost.transcript as any;
    const silentLease = await tm.sessions.leaseBackgroundSession(silentBotId);
    try {
      const publicGroupPosts: any[] = [];
      const groupTransport = {
        onUpdate: (update: any) => {
          if (update?.type === "send-message") {
            publicGroupPosts.push(update.message);
          }
        },
      };
      const hooks = tm.runnerRegistry.runnerHooksFor(silentLease.session, groupTransport);
      const groupMemberRunner = service.routingTurnExecutionProvider.createGroupMemberRunner(
        silentLease.session,
        hooks,
        { originRoomId: "room-direct-check" },
      ) as AcpSandRunner;
      assert.ok(groupMemberRunner instanceof AcpSandRunner);
      tm.runnerRegistry.wireRunnerLifecycle(groupMemberRunner, silentLease.session, "room-direct-check", {
        roomAgentId: "room-direct-check",
        roomName: "Engineering Room",
      });

      const outcome = await groupMemberRunner.run(
        "[SCENARIO:GROUP_SILENT_PASS] Room check for SilentBot",
        { isGroupMemberTurn: true, requestSource: "turn" },
      );
      assert.equal(outcome.sentMessageCount, 0);
      assert.deepEqual(
        publicGroupPosts,
        [],
        "Raw agent_message_chunk ('Thinking... NO_REPLY') must NEVER be emitted to group transport",
      );

      const diag = groupMemberRunner.getLastTurnDiagnostics();
      assert.ok(diag);
      assert.equal(diag.isGroupMember, true);
      assert.equal(diag.suppressedGroupRawText, true);
      assert.ok(diag.rawAssistantChunks.includes("NO_REPLY"));

      // Verify Signal #4 (`onAcpAssistantOrThoughtChunk`) still advanced `step_epoch` after PreToolUse!
      const steerSnap = service.acpSteerCoordinator.getSessionSnapshot(diag.ogbsSessionId);
      assert.ok(
        steerSnap.currentStepEpoch >= 1,
        `Expected group raw chunk after PreToolUse to advance step_epoch >= 1 (actual=${steerSnap.currentStepEpoch})`,
      );
    } finally {
      silentLease?.[Symbol.dispose]?.();
    }

    // 3B. Speaking group member turn (`createGroupMemberRunner` + real `CreateGrokBotRoom`):
    //     internal raw chunks stay hidden, ONLY explicit `SendMessage` reaches the room!
    const roomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "M4-T3 Multi-Bot Architecture Room",
        description: "Verify ACP group speaking discipline",
        memberAgentIds: [silentBotId, speakerBotId],
      },
      token,
    );
    assert.equal(roomRes.status, 200);
    const roomId = String(roomRes.data.agent.id);

    const speakerLease = await tm.sessions.leaseBackgroundSession(speakerBotId);
    try {
      const deliveredToRoom: any[] = [];
      const roomTransport = {
        onUpdate: (update: any) => {
          if (update?.type === "send-message") {
            deliveredToRoom.push(update.message);
          }
        },
      };
      const speakerHooks = tm.runnerRegistry.runnerHooksFor(speakerLease.session, roomTransport);
      const speakerGroupRunner = service.routingTurnExecutionProvider.createGroupMemberRunner(
        speakerLease.session,
        speakerHooks,
        { originRoomId: roomId },
      ) as AcpSandRunner;

      const speakOutcome = await speakerGroupRunner.run(
        "[SCENARIO:GROUP_SPEAK_ONCE] SPEAK_NOW in room",
        { isGroupMemberTurn: true, requestSource: "turn" },
      );
      assert.equal(speakOutcome.sentMessageCount, 1);
      assert.equal(deliveredToRoom.length, 1);
      assert.equal(
        deliveredToRoom[0]?.content,
        "Public room update from SpeakerBot via SendMessage!",
      );
      assert.ok(
        !String(deliveredToRoom[0]?.content).includes("NO_REPLY"),
        "Internal scratchpad text must never leak into public group post",
      );
    } finally {
      speakerLease?.[Symbol.dispose]?.();
      // Remove temporary group room so sidebar displays 100% 1:1 single-avatar bots for UI verification
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
        { id: roomId },
        token,
      ).catch(() => {});
    }
  });

  it("4. executes real bin/ogbs-steer-hook.mjs mid-turn steering, InterruptGrokBotAgentRun (session/cancel), and StartFresh/RollBack/Delete old ACP PID termination", async () => {
    const created = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Lifecycle & Hook-Steer Bot" },
      token,
    );
    assert.equal(created.status, 200);
    const agentId = String(created.data.agent.id);
    service.routingTurnExecutionProvider.setAgentRoute(agentId, {
      provider: "acp",
      cliKind: "claude",
    });

    // 4A. Mid-Turn Steering via REAL `bin/ogbs-steer-hook.mjs` -> `/internal/acp-steer/drain` -> `AcpSteerCoordinator`
    const steerMarker = path.join(tmpRoot, "steer-turn-marker.json");
    const initialSend = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId,
        messageId: `nonce-steer-init-${crypto.randomUUID()}`,
        text: `Start deployment [SCENARIO:MID_TURN_HOOK_STEER] MARKER_FILE=${steerMarker}`,
      },
      token,
    );
    assert.equal(initialSend.status, 200);

    await waitFor(() => fs.existsSync(steerMarker), 10_000, 30, "ACP child step-1 marker");
    const step1Info = JSON.parse(fs.readFileSync(steerMarker, "utf8")) as { pid: number };
    assert.ok(step1Info.pid > 0 && isPidAlive(step1Info.pid));

    // Send mid-turn user message while turn is actively running!
    const steerText = "Cancel prod-us-east-1 deploy immediately and switch to staging-eu-west-1!";
    const steerNonce = `nonce-steer-mid-${crypto.randomUUID()}`;
    const midTurnSend = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId,
        messageId: steerNonce,
        text: steerText,
      },
      token,
    );
    assert.equal(midTurnSend.status, 200);
    fs.writeFileSync(`${steerMarker}.steered`, "1", "utf8");

    await waitFor(async () => {
      const liveState = service.watchHub.getAgentLiveState(agentId);
      return fs.existsSync(`${steerMarker}.hooks.json`) && liveState?.isRunning === false;
    }, 15_000, 35, "mid-turn steered ACP turn completion");

    const hookAudit = JSON.parse(fs.readFileSync(`${steerMarker}.hooks.json`, "utf8")) as {
      pid: number;
      shellDecision: string;
      shellReason: string;
      writeDecision: string;
      writeReason: string;
    };
    assert.equal(hookAudit.pid, step1Info.pid, "Mid-turn steer must run in-place on the SAME ACP PID");
    assert.equal(hookAudit.shellDecision, "deny", "First mutating PreToolUse (Shell) must be denied");
    assert.ok(
      hookAudit.shellReason.includes(`<user_query>\n${steerText}\n</user_query>`),
      "First mutating PreToolUse denial must carry <user_query> steer wrapper",
    );
    assert.equal(
      hookAudit.writeDecision,
      "deny",
      "Second mutating PreToolUse (Write) in same step_epoch must ALSO be denied",
    );
    assert.equal(
      hookAudit.writeReason,
      SHORT_SAME_EPOCH_SKIP_NOTICE,
      "Same-epoch second mutating tool denial must return short notice without duplicating <user_query>",
    );

    const postEpochAudit = JSON.parse(
      fs.readFileSync(`${steerMarker}.post_epoch.json`, "utf8"),
    ) as { postEpochDecision: string };
    assert.equal(
      postEpochAudit.postEpochDecision,
      "allow",
      "After usage_update + assistant chunk advance step_epoch, subsequent mutating tool must be allowed",
    );

    const listedAfterSteer = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId, limit: 30 },
      token,
    );
    const decodedAfterSteer = (listedAfterSteer.data.entries ?? []).map((e: any) => ({
      kind: e.entryKind,
      body: JSON.parse(Buffer.from(e.body, "base64").toString("utf8")),
    }));
    assert.ok(
      decodedAfterSteer.some(
        (e: any) =>
          e.kind === "send-message" &&
          String(e.body.message?.content ?? "").includes("staging-eu-west-1"),
      ),
      "Assistant reply must address the mid-turn steered user message in the same turn",
    );

    // Verify `acpSteeringEnabled: false` returns `steer(...) === false`
    const tm = service.host.sandHost.transcript as any;
    const noSteerLease = await tm.sessions.leaseBackgroundSession(agentId);
    try {
      const disabledRunner = new AcpSandRunner({
        session: noSteerLease.session,
        hooks: tm.runnerRegistry.runnerHooksFor(noSteerLease.session),
        supervisor: service.acpSupervisor,
        mcpBridge: service.internalMcpBridge,
        steerCoordinator: service.acpSteerCoordinator,
        acpSteeringEnabled: false,
      });
      assert.equal(disabledRunner.isSteeringSupported(), false);
      assert.equal(disabledRunner.steer("should not steer when disabled"), false);
    } finally {
      noSteerLease?.[Symbol.dispose]?.();
    }

    // 4B. `InterruptGrokBotAgentRun` -> ACP `session/cancel` & clears uncommitted `SteerQueue`
    const interruptMarker = path.join(tmpRoot, "interrupt-turn-marker.json");
    const longSend = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId,
        messageId: `nonce-long-${crypto.randomUUID()}`,
        text: `Run [SCENARIO:LONG_INTERRUPTIBLE_TURN] MARKER_FILE=${interruptMarker}`,
      },
      token,
    );
    assert.equal(longSend.status, 200);
    await waitFor(() => fs.existsSync(interruptMarker), 8_000, 30, "long turn started");

    const activeManagedBeforeInterrupt = service.acpSupervisor.getSession(agentId, "");
    assert.ok(activeManagedBeforeInterrupt);
    const ogbsIdDuringInterrupt = activeManagedBeforeInterrupt.ogbsSessionId;
    const pidBeforeRollback = activeManagedBeforeInterrupt.pid!;
    assert.ok(isPidAlive(pidBeforeRollback));

    // Queue a steer right before hard interrupt to confirm cancelTurn clears uncommitted items
    service.acpSteerCoordinator.enqueueSteer(ogbsIdDuringInterrupt, {
      text: "Pending steer before cancel",
    });
    assert.equal(service.acpSteerCoordinator.hasPendingOrLeasedSteer(ogbsIdDuringInterrupt), true);

    const interruptRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/InterruptGrokBotAgentRun",
      { agentId, reason: "user_clicked_stop" },
      token,
    );
    assert.equal(interruptRes.status, 200);
    assert.equal(interruptRes.data.hadActiveRun, true);
    assert.equal(
      service.acpSteerCoordinator.hasPendingOrLeasedSteer(ogbsIdDuringInterrupt),
      false,
      "InterruptGrokBotAgentRun must clear uncommitted PENDING/LEASED steer items",
    );
    await waitFor(
      () => service.watchHub.getAgentLiveState(agentId)?.isRunning === false,
      5_000,
      30,
      "isRunning=false after interrupt",
    );

    // 4C. `RollBackGrokBotConversation` -> completely destroys old ACP subprocess PID & unregisters MCP session
    const rollbackRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
      { agentId },
      token,
    );
    assert.equal(rollbackRes.status, 200);
    await waitFor(
      () => !isPidAlive(pidBeforeRollback),
      5_000,
      35,
      "Old ACP child PID terminated on RollBackGrokBotConversation",
    );
    assert.equal(service.internalMcpBridge.hasSession(ogbsIdDuringInterrupt), false);

    // Run a fresh turn -> spawns brand-new ACP PID (`pid2 !== pidBeforeRollback`), then `StartFreshGrokBotConversation` kills `pid2`!
    const postRollbackSend = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId,
        messageId: `nonce-post-rb-${crypto.randomUUID()}`,
        text: "Turn on fresh ACP process after rollback",
      },
      token,
    );
    assert.equal(postRollbackSend.status, 200);

    await waitFor(
      () => Boolean(service.acpSupervisor.getSession(agentId, "")?.pid),
      8_000,
      35,
      "New ACP session spawned after rollback",
    );
    const managed2 = service.acpSupervisor.getSession(agentId, "")!;
    const pid2 = managed2.pid!;
    const ogbsId2 = managed2.ogbsSessionId;
    assert.notEqual(pid2, pidBeforeRollback);
    await waitFor(
      () => service.watchHub.getAgentLiveState(agentId)?.isRunning === false,
      10_000,
      35,
      "post-rollback turn settled",
    );

    const startFreshRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/StartFreshGrokBotConversation",
      { agentId },
      token,
    );
    assert.equal(startFreshRes.status, 200);
    await waitFor(
      () => !isPidAlive(pid2),
      5_000,
      35,
      "ACP child PID2 terminated on StartFreshGrokBotConversation",
    );
    assert.equal(service.internalMcpBridge.hasSession(ogbsId2), false);

    // `DeleteGrokBotAgent` also terminates any live ACP child PID cleanly
    const tempAgentRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Disposable ACP Bot" },
      token,
    );
    const tempAgentId = String(tempAgentRes.data.agent.id);
    service.routingTurnExecutionProvider.setAgentRoute(tempAgentId, "acp");
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: tempAgentId,
        messageId: `nonce-del-${crypto.randomUUID()}`,
        text: "Spawn ACP PID before delete",
      },
      token,
    );
    await waitFor(
      () =>
        Boolean(service.acpSupervisor.getSession(tempAgentId, "")?.pid) &&
        service.watchHub.getAgentLiveState(tempAgentId)?.isRunning === false,
      10_000,
      35,
      "disposable ACP turn settled",
    );
    const pid3 = service.acpSupervisor.getSession(tempAgentId, "")!.pid!;
    assert.ok(isPidAlive(pid3));

    const delRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
      { id: tempAgentId },
      token,
    );
    assert.equal(delRes.status, 200);
    await waitFor(() => !isPidAlive(pid3), 5_000, 35, "ACP child PID3 terminated on DeleteGrokBotAgent");
  });

  it(
    "5. captures real unmodified Grok Bot 1.17.0 desktop UI screenshot connected to INFERENCE_PROVIDER=acp service after multi-turn streaming, MCP SendMessage, and Hook steering",
    { skip: process.env.OGBS_SKIP_DESKTOP_UI === "1" },
    async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Unmodified Grok Bot 1.17.0 desktop binary required at ${GROK_BOT_BIN}`,
    );
    assert.equal(service.config.inferenceProvider, "acp");

    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m4t3-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_PATH), { recursive: true });

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      // Seed companion 1:1 ACP bots with clean sidebar preview summaries so >= 6 rows render vertical sidebar
      const companionSpecs = [
        {
          name: "Codex ACP Sandbox Worker",
          prompt: "Verify 45-method BaseSandRunnerAdapter lifecycle contract on RunnerRegistry.",
        },
        {
          name: "Cursor ACP Group Guard",
          prompt: "[SCENARIO:SEND_AND_DUPLICATE_CHUNK] Confirm single-bubble deduplication.",
        },
      ];
      for (const spec of companionSpecs) {
        const cRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotAgent",
          { name: spec.name },
          token,
        );
        assert.equal(cRes.status, 200);
        const cId = String(cRes.data.agent.id);
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: cId,
            messageId: `ui-comp-${crypto.randomUUID()}`,
            text: spec.prompt,
          },
          token,
        );
        await waitFor(
          () => service.watchHub.getAgentLiveState(cId)?.isRunning === false,
          12_000,
          40,
          `companion ${spec.name} settled`,
        );
      }

      // Create primary 1:1 Main Bot ("M4-T3 ACP SandRunner") — single large colorful 1:1 avatar + orange Main Bot star!
      const mainCreate = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotAgent",
        {
          name: "M4-T3 ACP SandRunner",
          description: "Path-B AcpSandRunner + RoutingTurnExecutionProvider + Hook Steer",
        },
        token,
      );
      assert.equal(mainCreate.status, 200);
      const uiAgentId = String(mainCreate.data.agent.id);

      const setMainRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: uiAgentId },
        token,
      );
      assert.equal(setMainRes.status, 200);
      assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

      // Turn 1 on Main Bot: Real-time ACP `agent_message_chunk` streaming
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: uiAgentId,
          messageId: `ui-turn1-${crypto.randomUUID()}`,
          text: "Stream live ACP status for RoutingTurnExecutionProvider and 45-method AcpSandRunner.",
        },
        token,
      );
      await waitFor(
        () => service.watchHub.getAgentLiveState(uiAgentId)?.isRunning === false,
        12_000,
        40,
        "UI Turn 1 settled",
      );

      // Turn 2 on Main Bot: MCP `SendMessage` tool execution + trailing chunk deduplication
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: uiAgentId,
          messageId: `ui-turn2-${crypto.randomUUID()}`,
          text: "Deliver verified MCP SendMessage report [SCENARIO:SEND_AND_DUPLICATE_CHUNK]",
        },
        token,
      );
      await waitFor(
        () => service.watchHub.getAgentLiveState(uiAgentId)?.isRunning === false,
        12_000,
        40,
        "UI Turn 2 settled",
      );

      // Turn 3 on Main Bot: Live mid-turn `ogbs-steer-hook.mjs` PreToolUse interception!
      const uiSteerMarker = path.join(tmpRoot, "ui-steer-marker.json");
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: uiAgentId,
          messageId: `ui-turn3a-${crypto.randomUUID()}`,
          text: `Deploy release v0.4.0 [SCENARIO:MID_TURN_HOOK_STEER] MARKER_FILE=${uiSteerMarker}`,
        },
        token,
      );
      await waitFor(() => fs.existsSync(uiSteerMarker), 10_000, 30, "UI Turn 3 step 1 marker");

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: uiAgentId,
          messageId: `ui-turn3b-${crypto.randomUUID()}`,
          text: "Hold prod! Switch target to staging-eu-west-1 via ACP PreToolUse hook steer.",
        },
        token,
      );
      fs.writeFileSync(`${uiSteerMarker}.steered`, "1", "utf8");

      await waitFor(
        () =>
          fs.existsSync(`${uiSteerMarker}.hooks.json`) &&
          service.watchHub.getAgentLiveState(uiAgentId)?.isRunning === false,
        15_000,
        40,
        "UI Turn 3 mid-turn steer settled",
      );

      // Verify clean transcript entries (4 user messages + 3 clean non-duplicated assistant replies)
      const checkEntries = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: uiAgentId, limit: 30 },
        token,
      );
      assert.equal(checkEntries.status, 200);
      const sendBubbles = (checkEntries.data.entries ?? []).filter(
        (e: any) => e.entryKind === "send-message",
      );
      assert.equal(
        sendBubbles.length,
        3,
        `Expected exactly 3 deduplicated assistant bubbles on Main Bot (got ${sendBubbles.length})`,
      );

      // Confirm >= 6 1:1 conversations and Main Bot at vertical sidebar row 0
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
      assert.ok(sortedIds.length >= 6, `Expected >= 6 sidebar rows, got ${sortedIds.length}`);
      assert.equal(sortedIds[0], uiAgentId, "M4-T3 ACP SandRunner must sit at vertical sidebar row 0");

      // Launch unmodified real `Grok Bot 1.17.0` desktop binary on isolated Xvfb!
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

      // Focus main window and select row 0 ("M4-T3 ACP SandRunner" Main Bot)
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
