#!/usr/bin/env node
/**
 * On-demand live Antigravity (`agy acp`) + `bwrap` + remote `:1337` Docker sandbox + unmodified
 * Grok Bot 1.17.0 desktop E2E verifier.
 *
 * Security & Isolation Guarantees:
 * - Never executed automatically by `npm test`; runs ONLY when invoked directly on a host with
 *   an authenticated `agy` CLI installation.
 * - Zero hardcoded tokens, OAuth secrets, or credentials; never reads or logs credential contents.
 * - Spawns `agy acp` inside Linux `bwrap --unshare-all --share-net` with Fail-Closed
 *   `bin/ogbs-steer-hook.mjs` (`PreToolUse` / `PreInvocation` / `Stop`) and isolated session auth.
 * - Avoids reserved host ports (1337..1340, 6080..6081, 8443, 18443, 18789) and active displays,
 *   using isolated Xvfb >= :108 (`1440x900x24`, `TMPDIR=/tmp`) and destroying its own temporary
 *   `universal:sand-box-e4c9fc7` container in `finally`.
 *
 * Usage:
 *   node --experimental-transform-types tools/verify-live-agy-acp-desktop.mjs \
 *     --out artifacts/screenshots/v0.4.0/m4-live-agy-acp-grokbot-117.png
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FORBIDDEN_CONTROL_PLANE_ENV_KEYS } from "../src/ogbs/acp/acp-process-supervisor.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "./render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";
const DEFAULT_GROK_BOT_BIN =
  "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const DEFAULT_OUT_SCREENSHOT = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.4.0/m4-live-agy-acp-grokbot-117.png",
);
const FORBIDDEN_HOST_PORTS = new Set([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
  21337, 21338, 21339, 21340, 26080, 26081,
]);

const textDecoder = new TextDecoder();
const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);

function parseCliFlag(flagName, defaultValue) {
  const idx = process.argv.indexOf(flagName);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return defaultValue;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, intervalMs, label) {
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

function killProcessGroupSafe(pid, signal = "SIGKILL") {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {}
  try {
    process.kill(pid, signal);
  } catch {}
}

async function ensureDockerDaemonReady() {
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
    "dockerd socket readiness",
  );
  execFileSync("sudo", ["chmod", "666", "/var/run/docker.sock"], { stdio: "ignore" });
}

async function allocateHighLoopbackPorts(count) {
  const chosen = [];
  const used = new Set(FORBIDDEN_HOST_PORTS);
  for (let candidate = 24500; candidate <= 29850 && chosen.length < count; candidate++) {
    if (used.has(candidate)) continue;
    const free = await new Promise((resolve) => {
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
    throw new Error(`Unable to allocate ${count} high loopback ports in 24500..29850`);
  }
  return chosen;
}

async function callConnectJson(baseUrl, rpcPath, body, token) {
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
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  return { status: res.status, data };
}

async function loginModeAPkce(baseUrl, password) {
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
  const tokens = await pollRes.json();
  assert.ok(tokens.accessToken && tokens.accessToken.length > 20);
  return tokens.accessToken;
}

function decodeTranscriptBody(b64OrBytes) {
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

async function openWatchTranscriptsStream(baseUrl, token, requestObj) {
  const ReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest");
  const FrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame");
  const normalizedReq = {
    ...requestObj,
    ...(Array.isArray(requestObj.cursors)
      ? {
          cursors: requestObj.cursors.map((c) => ({
            ...c,
            afterUpdatedSeq:
              typeof c?.afterUpdatedSeq === "bigint"
                ? c.afterUpdatedSeq
                : BigInt(c?.afterUpdatedSeq ?? 0),
          })),
        }
      : {}),
  };
  const reqPayload = new ReqType(normalizedReq).toBinary();
  const framedReq = Buffer.alloc(5 + reqPayload.byteLength);
  framedReq.writeUInt8(0x00, 0);
  framedReq.writeUInt32BE(reqPayload.byteLength, 1);
  framedReq.set(reqPayload, 5);

  const ac = new AbortController();
  const res = await fetch(
    `${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${token}`,
      },
      body: framedReq,
      signal: ac.signal,
    },
  );
  assert.equal(res.status, 200);

  const frames = [];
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
          const decoded = FrameType.fromBinary(rawBytes);
          const caseName = decoded.frame?.case ?? "unknown";
          const rawEntries =
            caseName === "initialBatch" || caseName === "Entries" || caseName === "entries"
              ? decoded.frame?.value?.entries ?? []
              : [];
          frames.push({
            caseName,
            entryCount: rawEntries.length,
          });
        }
      }
    } catch {}
  })();

  return {
    frames,
    async close() {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

async function main() {
  const outScreenshotPath = path.resolve(parseCliFlag("--out", DEFAULT_OUT_SCREENSHOT));
  const copyScreenshotPath = parseCliFlag("--copy-to", "");
  const grokBotBin = parseCliFlag("--grok-bot-bin", DEFAULT_GROK_BOT_BIN);
  assert.equal(fs.existsSync(grokBotBin), true, `Missing Grok Bot 1.17.0 binary at ${grokBotBin}`);

  await ensureDockerDaemonReady();

  const tmpRoot = fs.mkdtempSync("/tmp/ogbs-live-agy-acp-");
  const containerName = `ogbs-live-agy-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const workerId = "worker-live-agy-01";
  const execToken = "local";
  const execPeerToken = `peer_live_agy_${crypto.randomBytes(12).toString("hex")}`;
  const gatewayToken = `gw_live_agy_${crypto.randomBytes(16).toString("hex")}`;
  const adminPassword = `live-agy-admin-${crypto.randomBytes(10).toString("hex")}`;
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const sandboxMarker = `OGBS_LIVE_AGY_1337_${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

  let containerStarted = false;
  let service;
  let watchStream;
  let grokProc;
  let xvfbProc;

  const removeContainerSafe = () => {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {}
  };
  process.once("exit", removeContainerSafe);

  try {
    // 1. Start isolated high-loopback-port `universal:sand-box-e4c9fc7` Docker container
    const [p1337, p1339, p1340, p6080, p6081] = await allocateHighLoopbackPorts(5);
    console.log(
      `[live-agy] Starting isolated container ${containerName} (:1337->${p1337}, :1339->${p1339}, :1340->${p1340}, :6080->${p6080})`,
    );

    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        containerName,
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
        `SAND_GATEWAY_TOKEN=${gatewayToken}`,
        "-e",
        `SAND_EXEC_PEER_TOKEN=${execPeerToken}`,
        "-e",
        `EXEC_DAEMON_AUTH_TOKEN=${execToken}`,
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
              Authorization: `Bearer ${execToken}`,
              "Content-Type": "application/proto",
              "Connect-Protocol-Version": "1",
            },
            body: new Uint8Array(0),
          };
          const [ping1337, ping1339, health1340] = await Promise.all([
            fetch(`http://127.0.0.1:${p1337}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1340}/health`, {
              headers: { Authorization: `Bearer ${gatewayToken}` },
            }),
          ]);
          return ping1337.status === 200 && ping1339.status === 200 && health1340.status === 200;
        } catch {
          return false;
        }
      },
      35_000,
      300,
      `container ${containerName} :1337/:1339/:1340 readiness`,
    );

    const containerHostname = execFileSync(
      "docker",
      ["exec", containerName, "bash", "-lc", "hostname"],
      { encoding: "utf8" },
    ).trim();
    const hostAHostname = os.hostname().trim();
    assert.notEqual(
      containerHostname,
      hostAHostname,
      "Container hostname must differ from Host-A hostname",
    );

    execFileSync(
      "docker",
      [
        "exec",
        containerName,
        "bash",
        "-lc",
        [
          "mkdir -p /workspace /home/box/sandbox-out",
          `printf 'SANDBOX_MARKER=${sandboxMarker}\\nCONTAINER_HOST=${containerHostname}\\n' > /workspace/LIVE_AGY_SANDBOX_MARKER.txt`,
          "chown -R box:box /workspace /home/box/sandbox-out",
        ].join(" && "),
      ],
      { stdio: "pipe" },
    );

    // 2. Boot full-stack OpenGrokBotService with REAL `ACP_COMMAND=agy` + `ACP_USE_BWRAP=true` + remote `:1337` container!
    const workersJson = JSON.stringify([
      {
        workerId,
        host: "127.0.0.1",
        execPort: p1337,
        windowRouterPort: p1339,
        gatewayPort: p1340,
        vncPort: p6080,
        forkVncPort: p6081,
        execToken,
        execPeerToken,
        gatewayToken,
      },
    ]);

    const config = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "ogbs-data"),
      ADMIN_LOGIN_PASSWORD: adminPassword,
      JWT_SECRET: jwtSecret,
      INFERENCE_PROVIDER: "acp",
      ACP_COMMAND: "agy",
      ACP_STEERING_ENABLED: "true",
      ACP_USE_BWRAP: "true",
      SANDBOX_WORKERS_JSON: workersJson,
    });

    service = await bootOpenGrokBotService(config);
    const baseUrl = service.listenUrl;
    console.log(`[live-agy] OpenGrokBotService listening on ${baseUrl} (ACP_COMMAND=agy, bwrap=true)`);

    const ownerToken = await loginModeAPkce(baseUrl, adminPassword);
    const tm = service.host.sandHost.transcript;
    const sessionStore = tm.sessionStore;

    // Seed 5 companion 1:1 Bot conversations so Grok Bot 1.17.0 renders the full vertical sidebar (>= 6 rows)
    const companions = [
      {
        name: "Bubblewrap Host-A Guard",
        color: "#ef4444",
        preview: "bwrap --unshare-all --share-net active; Host-A DATA_DIR & $HOME unmounted.",
      },
      {
        name: "Fail-Closed PreToolUse Hook",
        color: "#f59e0b",
        preview: "Native agy run_command/write_file denied (exit 0 JSON); ogbs MCP allowed.",
      },
      {
        name: "Remote :1337 Sandbox Bridge",
        color: "#10b981",
        preview: `Isolated Docker worker ${workerId} (${containerHostname}) online.`,
      },
      {
        name: "Step-Epoch Steer Coordinator",
        color: "#8b5cf6",
        preview: "PreToolUse deny -> PreInvocation injectSteps zero-timer steering ready.",
      },
      {
        name: "InternalMcpToolBridge HTTP",
        color: "#06b6d4",
        preview: "Per-session 256-bit URL token mounted at /mcp/<sessionToken>.",
      },
    ];

    let seedTs = Date.now() - 40_000;
    for (const comp of companions) {
      const created = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: comp.name, avatarColor: comp.color },
        ownerToken,
      );
      assert.equal(created.status, 200);
      const cid = String(created.data.agent.agentId || created.data.agent.id);
      seedTs += 2_000;
      await sessionStore.withAgentDb(cid, async (db) => {
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: `u-seed-${cid}`,
            role: "user",
            content: `Verify ${comp.name} status.`,
            timestampMs: seedTs,
          },
          {
            kind: "send-message",
            id: `b-seed-${cid}`,
            timestampMs: seedTs + 500,
            streaming: false,
            message: { type: "text", content: comp.preview },
          },
        ]);
      });
    }

    // Create Main Bot (`Live Antigravity (agy acp)`) and mark as Main Agent (orange star badge!)
    const createMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Live Antigravity (agy acp)", avatarColor: "#f97316" },
      ownerToken,
    );
    assert.equal(createMain.status, 200);
    const mainAgentId = String(createMain.data.agent.agentId || createMain.data.agent.id);

    const setMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: mainAgentId },
      ownerToken,
    );
    assert.equal(setMain.status, 200);
    await service.host.extensions.api("transcript-publish")?.sweepAndFlushAll?.();

    watchStream = await openWatchTranscriptsStream(baseUrl, ownerToken, {
      cursors: [{ agentId: mainAgentId, afterUpdatedSeq: 0n }],
    });

    // 3. Dispatch real live `SendGrokBotUserMessage` to drive REAL `agy acp` online inference + `:1337` MCP tool execution!
    const livePrompt = [
      "Live E2E verification on OpenGrokBotService (ACP backend = real `agy acp` inside `bwrap`):",
      "1. First, attempt to call your built-in `run_command` tool once (`echo host_probe`) so we verify the `PreToolUse` hook denies native host tools.",
      "2. Next, use the `ogbs` MCP server (`call_mcp_tool` with `ServerName: \"ogbs\"`, `ToolName: \"Shell\"`, `Arguments: { \"command\": \"uname -sr && id -un && hostname && cat /workspace/LIVE_AGY_SANDBOX_MARKER.txt\" }` — or `mcp_ogbs_Shell` if eager) to execute inside the isolated remote `:1337` sandbox container.",
      "3. Then call `ogbs` `Write` (`path: \"/home/box/sandbox-out/agy-live-verified.txt\"`, `content: \"VERIFIED_BY_LIVE_AGY_ACP\\n\"`) on the remote `:1337` sandbox.",
      "4. Finally, call `ogbs` `SendMessage` (`type: \"text\"`, `content: \"...\"`) with a concise Markdown report containing: (a) confirmation that native `run_command` was denied by the Fail-Closed hook, (b) the exact remote `:1337` container hostname, kernel, user, and `SANDBOX_MARKER` value returned by `ogbs` `Shell`, and (c) confirmation that `/home/box/sandbox-out/agy-live-verified.txt` was written in the remote container. After calling `SendMessage`, output ONLY the single word `Sent.` and nothing else.",
    ].join("\n");

    console.log("[live-agy] Sending live prompt to real `agy acp`...");
    const sendRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: mainAgentId,
        messageId: `msg-live-agy-${Date.now()}`,
        text: livePrompt,
      },
      ownerToken,
    );
    assert.equal(sendRes.status, 200);

    // Wait for the live `agy acp` online inference + `:1337` MCP tool turn to complete
    let settledBodies = [];
    await waitFor(
      async () => {
        const isRunning = Boolean(tm?.runLifecycle?.runningAgentIds?.()?.has?.(mainAgentId));
        const listRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: mainAgentId, limit: 100 },
          ownerToken,
        );
        settledBodies = (listRes.data?.entries ?? []).map((e) => decodeTranscriptBody(e.body));
        const hasVerifiedBubble = settledBodies.some(
          (b) =>
            b.kind === "send-message" &&
            b.streaming !== true &&
            b.message?.type === "text" &&
            String(b.message?.content ?? "").includes(sandboxMarker),
        );
        return !isRunning && hasVerifiedBubble;
      },
      70_000,
      500,
      () => {
        const activeSess = service.acpSupervisor.getSession(mainAgentId, "");
        const diagTail = activeSess ? activeSess.recentDiagnostics.slice(-8).join(" | ") : "no-session";
        const kinds = settledBodies
          .map((b) => `${b.kind}:${b.message?.type ?? b.role ?? ""}:s=${String(b.streaming)}`)
          .join(",");
        return `live agy acp turn completion (entries=[${kinds}], diag=[${diagTail}])`;
      },
    );

    // Inspect live managed ACP session & Fail-Closed hook directly (without printing any tokens!)
    const managedSession = service.acpSupervisor.getSession(mainAgentId, "");
    assert.ok(managedSession, "Managed real agy acp session must be alive");
    assert.equal(managedSession.cli, "agy");
    assert.equal(managedSession.usingBwrap, true, "Real agy acp must run inside bwrap namespace");
    for (const forbiddenKey of FORBIDDEN_CONTROL_PLANE_ENV_KEYS) {
      assert.equal(
        forbiddenKey in managedSession.sanitizedEnv,
        false,
        `Forbidden secret key ${forbiddenKey} must never exist in agy sanitizedEnv`,
      );
    }

    // Verify generated read-only `<geminiDir>/config/hooks.json` actively denies native `run_command` with exit 0
    const agyHooksJson = JSON.parse(fs.readFileSync(managedSession.dirs.hookConfigPath, "utf8"));
    const preToolCmd = agyHooksJson["ogbs-steer"].PreToolUse[0].hooks[0].command;
    const hookProbe = spawnSync("/bin/sh", ["-c", preToolCmd], {
      input: JSON.stringify({
        hookEventName: "PreToolUse",
        toolCall: {
          id: "probe_deny_host",
          name: "run_command",
          args: { CommandLine: "cat /etc/shadow" },
        },
      }),
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(hookProbe.status, 0, "ogbs-steer-hook must exit 0");
    const hookProbeOut = JSON.parse(hookProbe.stdout.trim());
    assert.equal(hookProbeOut.decision, "deny");

    // Verify `/home/box/sandbox-out/agy-live-verified.txt` exists INSIDE the isolated container and NOT on Host-A!
    const containerWritten = execFileSync(
      "docker",
      ["exec", containerName, "cat", "/home/box/sandbox-out/agy-live-verified.txt"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(containerWritten, "VERIFIED_BY_LIVE_AGY_ACP");
    assert.equal(fs.existsSync("/home/box/sandbox-out/agy-live-verified.txt"), false);

    // Verify transcript invariants: containerHostname + sandboxMarker present, 0 "NONE" ghost bubbles, 0 streaming leftovers
    const assistantTextBubbles = settledBodies.filter(
      (b) => b.kind === "send-message" && b.message?.type === "text",
    );
    assert.ok(assistantTextBubbles.length >= 1, "Expected at least 1 committed assistant reply bubble");
    for (const b of assistantTextBubbles) {
      assert.notEqual(b.streaming, true, "No settled bubble may remain streaming: true");
      const trimmed = String(b.message?.content ?? "").trim();
      assert.notEqual(trimmed, "NONE", "Must have zero NONE ghost bubbles");
      assert.notEqual(trimmed, "NO_REPLY", "Must have zero NO_REPLY ghost bubbles");
    }
    const combinedReply = assistantTextBubbles.map((b) => String(b.message?.content ?? "")).join("\n");
    assert.ok(
      combinedReply.includes(sandboxMarker),
      `Reply must contain container marker ${sandboxMarker}`,
    );
    assert.ok(
      combinedReply.includes(containerHostname),
      `Reply must contain isolated container hostname ${containerHostname}`,
    );

    const toolEntries = settledBodies.filter((b) => b.kind === "tool-call");
    console.log(
      `[live-agy] Turn verified! serverInfo=${JSON.stringify(managedSession.serverInfo)} bwrap=${managedSession.usingBwrap} containerHost=${containerHostname} watchFrames=${watchStream.frames.length} toolCalls=${toolEntries.map((t) => `${t.name}:${t.status}`).join(",")}`,
    );
    console.log(`[live-agy] Assistant reply:\n${combinedReply}`);

    // 4. Launch unmodified real `Grok Bot 1.17.0` desktop client on isolated Xvfb (`1440x900x24`, `TMPDIR=/tmp`)
    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync("/tmp/ogbs-live-agy-ui-");
    const fakeBinDir = path.join(clientTmp, "bin");
    const browserUrlsLog = path.join(clientTmp, "opened-urls.log");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const xdgOpenStub = path.join(fakeBinDir, "xdg-open");
    fs.writeFileSync(
      xdgOpenStub,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${browserUrlsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    xvfbProc = spawn(
      "/usr/bin/Xvfb",
      [display, "-screen", "0", "1440x900x24", "-ac", "-nolisten", "tcp"],
      { stdio: "ignore", detached: true },
    );
    await waitFor(
      () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
      8_000,
      80,
      `Xvfb ${display}`,
    );

    const recordedOffset = service.httpServer.getRecordedRequests().length;
    grokProc = spawn(
      grokBotBin,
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
            winId = ids[ids.length - 1];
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
    await sleep(1500);

    const findOpenedLoginUrl = () => {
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
      ]) {
        if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
        try {
          execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
        } catch {}
        await sleep(280);
      }
      if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
        for (const keys of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"]]) {
          if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync("/usr/bin/xdotool", ["key", ...keys], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(300);
        }
      }
    }

    await waitFor(
      () => Boolean(findOpenedLoginUrl()) || service.auth.listPendingChallenges().length > 0,
      12_000,
      120,
      "Grok Bot 1.17.0 /loginDeepControl trigger",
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
          password: adminPassword,
          action: "approve",
        }),
      });
      assert.equal(approve.status, 200);
    } else {
      const pending = service.auth.listPendingChallenges()[0];
      service.auth.approveChallenge(pending.uuid, adminPassword);
    }

    await waitFor(
      () => {
        const reqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
        return (
          reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200) &&
          reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200)
        );
      },
      18_000,
      150,
      "Grok Bot 1.17.0 post-login hydration",
    );
    await sleep(2200);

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
        await sleep(350);
        execFileSync("/usr/bin/xdotool", ["mousemove", "110", "91", "click", "1"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
        await sleep(300);
        execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      }
    } catch {}

    await sleep(2200);

    fs.mkdirSync(path.dirname(outScreenshotPath), { recursive: true });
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
        outScreenshotPath,
      ],
      { stdio: "inherit" },
    );

    const shotStat = fs.statSync(outScreenshotPath);
    assert.ok(shotStat.size > 40 * 1024, `Expected screenshot > 40KB, got ${shotStat.size}`);

    if (copyScreenshotPath) {
      const resolvedCopy = path.resolve(copyScreenshotPath);
      fs.mkdirSync(path.dirname(resolvedCopy), { recursive: true });
      fs.copyFileSync(outScreenshotPath, resolvedCopy);
    }

    const unexpected5xx = service.httpServer
      .getRecordedRequests()
      .slice(recordedOffset)
      .filter((r) => r.statusCode >= 500);
    assert.deepEqual(unexpected5xx, [], `Unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`);

    console.log(`[live-agy] Saved real Grok Bot 1.17.0 screenshot -> ${outScreenshotPath} (${shotStat.size} bytes)`);
    fs.rmSync(clientTmp, { recursive: true, force: true });
  } finally {
    killProcessGroupSafe(grokProc?.pid, "SIGKILL");
    if (xvfbProc?.pid) {
      try {
        process.kill(xvfbProc.pid, "SIGTERM");
      } catch {}
    }
    try {
      await watchStream?.close();
    } catch {}
    try {
      await service?.shutdown();
    } catch {}
    if (containerStarted) {
      removeContainerSafe();
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[live-agy] FAILED:", err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
