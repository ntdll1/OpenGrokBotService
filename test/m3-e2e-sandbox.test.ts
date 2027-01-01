import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

import {
  AttachmentReadOutcome,
  SAND_BOX_MODEL_VISIBLE_DATA_ROOT,
  StoreDirectoryListingMode,
  normalizeAttachmentReadPath,
  resolveHostPathForAttachmentRead,
  sha256Hex,
} from "../src/ogbs/box/remote-file-and-store-bridge.ts";
import { E4C9FC7_BROWSER_DRIVER_BOX_PATH } from "../src/ogbs/box/remote-worker-sand-box.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { VNC_SESSION_COOKIE_NAME } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const EXPECTED_PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_DIR = path.join(REPO_ROOT, "artifacts/screenshots/v0.3.0");
const SCREENSHOT_SANDBOX_TOOLS = path.join(
  SCREENSHOT_DIR,
  "m3-t4-grokbot-117-sandbox-tools.png",
);
const SCREENSHOT_EMBEDDED_NOVNC = path.join(
  SCREENSHOT_DIR,
  "m3-t4-grokbot-117-embedded-novnc.png",
);

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
  21337, 21338, 21339, 21340, 26080, 26081,
]);

function buildValidSinglePagePdfBytes(): Buffer {
  const contentStream = [
    "BT",
    "/F1 18 Tf",
    "54 720 Td",
    "(OpenGrokBotService Sandbox Audit Report) Tj",
    "/F1 12 Tf",
    "0 -28 Td",
    "(Worker: worker-real-01 | Mode: Zero-Shared-Disk :1337) Tj",
    "0 -20 Td",
    "(Artifact: /home/box/sandbox-out/sandbox-audit-report.pdf) Tj",
    "0 -20 Td",
    "(Verification: Staged upload + SkillStore sync + AgentStore confinement) Tj",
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
  intervalMs = 80,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  const resolvedLabel = typeof label === "function" ? label() : label;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${resolvedLabel}`);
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
  assert.ok(pollJson.accessToken && pollJson.accessToken.length > 20);
  return pollJson.accessToken;
}

function writeToolCallSse(
  res: http.ServerResponse,
  toolCallId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
): void {
  const argsJson = JSON.stringify(argsObj);
  const half = Math.max(1, Math.floor(argsJson.length / 2));
  const chunk1 = argsJson.slice(0, half);
  const chunk2 = argsJson.slice(half);

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const frames = [
    {
      id: `chatcmpl-${toolCallId}`,
      object: "chat.completion.chunk",
      model: "gpt-4.1",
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
                function: { name: toolName, arguments: chunk1 },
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
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { arguments: chunk2 },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  ];

  for (const f of frames) {
    res.write(`data: ${JSON.stringify(f)}\n\n`);
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeParallelToolCallsSse(
  res: http.ServerResponse,
  calls: ReadonlyArray<{
    toolCallId: string;
    toolName: string;
    argsObj: Record<string, unknown>;
  }>,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  const deltaCalls = calls.map((c, index) => ({
    index,
    id: c.toolCallId,
    type: "function",
    function: {
      name: c.toolName,
      arguments: JSON.stringify(c.argsObj),
    },
  }));

  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-parallel-${Date.now()}`,
      object: "chat.completion.chunk",
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: deltaCalls,
          },
          finish_reason: "tool_calls",
        },
      ],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeStopSse(res: http.ServerResponse, content: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(
    `data: ${JSON.stringify({
      id: `chatcmpl-stop-${Date.now()}`,
      object: "chat.completion.chunk",
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function extractCookieValueAndAttrs(
  setCookieHeader: string | null,
  expectedCookieName: string,
): { value: string; attrs: string } {
  assert.ok(setCookieHeader, `Expected Set-Cookie header containing ${expectedCookieName}`);
  const prefix = `${expectedCookieName}=`;
  assert.ok(
    setCookieHeader.startsWith(prefix),
    `Expected Set-Cookie to start with ${prefix}, got: ${setCookieHeader}`,
  );
  const semiIdx = setCookieHeader.indexOf(";");
  const rawVal =
    semiIdx >= 0
      ? setCookieHeader.slice(prefix.length, semiIdx)
      : setCookieHeader.slice(prefix.length);
  const attrs = semiIdx >= 0 ? setCookieHeader.slice(semiIdx + 1).trim() : "";
  return { value: decodeURIComponent(rawVal), attrs };
}

function isValidPngOrWebpImageBytes(buf: Buffer): boolean {
  if (buf.byteLength < 16) return false;
  const isPng = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const isWebp =
    buf.subarray(0, 4).equals(Buffer.from("RIFF", "ascii")) &&
    buf.subarray(8, 12).equals(Buffer.from("WEBP", "ascii"));
  return isPng || isWebp;
}

function extractAllPngDataUrlsFromMessages(messages: any[]): Buffer[] {
  const images: Buffer[] = [];
  for (const msg of messages ?? []) {
    if (!Array.isArray(msg?.content)) {
      continue;
    }
    for (const part of msg.content) {
      const url: unknown = part?.image_url?.url;
      if (typeof url === "string") {
        const m = /^data:image\/(?:png|webp);base64,(.+)$/s.exec(url);
        if (m?.[1]) {
          images.push(Buffer.from(m[1], "base64"));
        }
      }
    }
  }
  return images;
}

function decodeTranscriptBody(b64OrBytes: unknown): Record<string, any> {
  if (typeof b64OrBytes === "string") {
    return JSON.parse(Buffer.from(b64OrBytes, "base64").toString("utf8"));
  }
  if (b64OrBytes instanceof Uint8Array) {
    return JSON.parse(Buffer.from(b64OrBytes).toString("utf8"));
  }
  return {};
}

async function readRfbBannerOverWebSocket(
  wsUrl: string,
  headers?: Record<string, string>,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(wsUrl, ["binary"], { headers });
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {}
      reject(new Error(`Timed out waiting for RFB banner on ${wsUrl}`));
    }, 8_000);

    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    ws.on("message", (data: WebSocket.RawData) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const text = buf.toString("latin1");
      if (text.startsWith("RFB ")) {
        clearTimeout(timer);
        ws.close();
        resolve(text.trim());
      }
    });
  });
}

describe("M3-T4 Full-Stack Real Sand-Box Docker Container + Live Embedded noVNC E2E", () => {
  const ADMIN_PASSWORD = "m3-t4-e2e-admin-password-2027";
  const JWT_SECRET = "m3-t4-e2e-jwt-secret-key-with-high-entropy-0123456789";
  const WORKER_ID = "worker-real-01";
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer_m3_t4_${crypto.randomBytes(12).toString("hex")}`;
  const GATEWAY_TOKEN = `gw_m3_t4_${crypto.randomBytes(16).toString("hex")}`;
  const CONTAINER_NAME = `ogbs-m3-e2e-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

  let tmpRoot = "";
  let p1337 = 0;
  let p1339 = 0;
  let p1340 = 0;
  let p6080 = 0;
  let p6081 = 0;
  let containerStarted = false;

  let mockOpenAiServer: http.Server | undefined;
  let mockOpenAiUrl = "";
  let openAiTurnDispatcher:
    | ((body: any, req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>)
    | undefined;
  const openAiHandlerErrors: Error[] = [];

  let service: RunningOpenGrokBotService | undefined;
  let ownerToken = "";
  let primaryAgentId = "";
  let pulledArtifactWireUrl = "";
  let pulledArtifactLocalPath = "";

  const removeTestContainerSafe = () => {
    try {
      execFileSync("docker", ["rm", "-f", CONTAINER_NAME], { stdio: "ignore" });
    } catch {}
  };

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3-t4-e2e-"));

    // 1. Allocate 5 unreserved high loopback ports (`24500..29850`)
    const ports = await allocateHighLoopbackPorts(5);
    [p1337, p1339, p1340, p6080, p6081] = ports as [number, number, number, number, number];
    for (const p of ports) {
      assert.equal(FORBIDDEN_HOST_PORTS.has(p), false, `Port ${p} must not touch reserved host ports`);
    }

    // 2. Start isolated real unmodified `universal:sand-box-e4c9fc7` Docker container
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

    // Wait for `:1337`, `:1339`, `:1340`, and `:6080` inside the isolated container to come online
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
      `real sand-box container (${CONTAINER_NAME}) :1337/:1339/:1340/:6080 readiness`,
    );

    // Seed inside the isolated container:
    //  a) `/workspace/README.md` + `/cursor/stores/home/*` files for workspace & confinement tests;
    //  b) A plain white-background text document on container `127.0.0.1:19080` for offline Playwright `Browser` tool verification.
    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        [
          "set -e",
          "mkdir -p /workspace/src /workspace/out /cursor/stores/home/metrics /tmp/ogbs-docroot",
          "cat <<'EOF' > /workspace/README.md\n# Workspace Sandbox Project\n\nDirectory layout:\n- /workspace/src/verify-env.sh\n- /home/box/sandbox-out/sandbox-audit-report.pdf\n- /cursor/stores/home/architecture-notes.md\nEOF",
          "cat <<'EOF' > /workspace/src/verify-env.sh\n#!/usr/bin/env bash\nset -euo pipefail\nuname -srm\nls -la /workspace /home/box/sandbox-out\nEOF",
          "chmod +x /workspace/src/verify-env.sh",
          "cat <<'EOF' > /cursor/stores/home/architecture-notes.md\n# OGBS Confined Store Notes\nstore=home\nmode=read-only-1337\nstatus=VERIFIED\nEOF",
          "printf '{\"quarter\":\"Q3\",\"sandboxLatencyMs\":12,\"zeroSharedDisk\":true}\\n' > /cursor/stores/home/metrics/q3.json",
          "cat <<'EOF' > /tmp/ogbs-docroot/index.html\n<!doctype html><html><head><meta charset=\"utf-8\"><title>sandbox-workspace-readme</title></head><body><pre>Workspace README (/workspace/README.md)\nworker=worker-real-01\nartifact=/home/box/sandbox-out/sandbox-audit-report.pdf\n</pre></body></html>\nEOF",
          "chown -R box:box /workspace /cursor /tmp/ogbs-docroot",
          "chmod -R a+rX /workspace /cursor /tmp/ogbs-docroot",
          "su - box -c 'nohup python3 -m http.server 19080 --bind 127.0.0.1 --directory /tmp/ogbs-docroot >/tmp/ogbs-docroot.log 2>&1 </dev/null &'",
          "for i in $(seq 1 20); do curl -fsS http://127.0.0.1:19080/ >/dev/null 2>&1 && break; sleep 0.1; done",
        ].join("\n"),
      ],
      { stdio: "pipe" },
    );

    // 3. Start local OpenAI Chat Completions SSE server driving real tool execution inside the container
    mockOpenAiServer = http.createServer((req, res) => {
      if (req.method === "POST" && (req.url ?? "").startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", async () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (openAiTurnDispatcher) {
              await openAiTurnDispatcher(body, req, res);
              return;
            }
            writeStopSse(res, "NONE");
          } catch (err) {
            openAiHandlerErrors.push(err instanceof Error ? err : new Error(String(err)));
            if (!res.headersSent) {
              res.writeHead(500, { "Content-Type": "application/json" });
            }
            res.end(JSON.stringify({ error: String(err) }));
          }
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) =>
      mockOpenAiServer!.listen(0, "127.0.0.1", () => resolve()),
    );
    const openAiPort = (mockOpenAiServer.address() as AddressInfo).port;
    mockOpenAiUrl = `http://127.0.0.1:${openAiPort}/v1`;

    // 4. Boot full-stack `bootOpenGrokBotService` using ONLY default M3-T4 production wiring (zero overrides!)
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

    const config = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "ogbs-data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockOpenAiUrl,
      OPENAI_API_KEY: "sk-m3-t4-local-e2e",
      OPENAI_MODEL: "gpt-4.1",
      SANDBOX_WORKERS_JSON: workersJson,
    });

    service = await bootOpenGrokBotService(config, {
      userComputerHeartbeatMs: 200,
    });

    const healthRes = await fetch(`${service.listenUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), {
      ok: true,
      service: "open-grokbot-service",
      version: EXPECTED_PKG_VERSION,
      sandboxEnabled: true,
    });

    ownerToken = await loginModeAPkce(service.listenUrl, ADMIN_PASSWORD);
  });

  after(async () => {
    try {
      await service?.shutdown();
    } catch {}
    if (mockOpenAiServer) {
      mockOpenAiServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockOpenAiServer!.close(() => resolve()));
    }
    if (containerStarted) {
      removeTestContainerSafe();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. executes real container :1337/:1339 Shell, FS Read/Write, X11 Screenshot/Computer multimodal PNGs, 520daed Playwright Browser navigation, SkillStore sync, upload staging, and SendMessage artifact pull", async () => {
    assert.ok(service, "service must be booted");
    assert.ok(service.workerPool.isEnabled(), "workerPool must be enabled by default");
    assert.ok(service.routingSandBox, "default M3-T4 wiring must activate RoutingWorkerSandBox");
    assert.ok(service.fileBridge, "default M3-T4 wiring must activate RemoteFileAndStoreBridge");

    const baseUrl = service.listenUrl;

    // Seed 5 companion 1:1 Temporal Bot conversations first so Grok Bot 1.17.0 renders the vertical sidebar (>= 6 rows)
    const companionSpecs = [
      {
        name: "Playwright 520daed Driver",
        color: "#06b6d4",
        preview: "Idempotent /tmp/.sand-browser bootstrap & Chromium CDP verified.",
      },
      {
        name: "AgentStore /cursor/stores",
        color: "#10b981",
        preview: "Read-only :1337 store listing active; ../ & symlink escapes blocked.",
      },
      {
        name: "Websockify RFB Tunnel",
        color: "#8b5cf6",
        preview: "Live RFB 003.008 binary handshake verified on :6080 & :6081.",
      },
      {
        name: "Gateway :1340 Sentinel",
        color: "#f59e0b",
        preview: "9-route allowlist active; /local-exec & /api/eval blocked with 403.",
      },
      {
        name: "Zero-Disk Blob Bridge",
        color: "#ec4899",
        preview: "Cross-host uploads staged to /tmp/ogbs-uploads & PDF artifacts pulled.",
      },
    ];

    const sessionStore = (service.host.extensions as any).api("session").store;
    let tsBase = Date.now() - 40_000;
    for (const spec of companionSpecs) {
      const created = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: spec.name, avatarColor: spec.color },
        ownerToken,
      );
      assert.equal(created.status, 200);
      const cid = String(created.data.agent.agentId || created.data.agent.id);
      tsBase += 3_000;
      await sessionStore.withAgentDb(cid, async (db: any) => {
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: `u-seed-${cid}`,
            role: "user",
            content: `Check live status for ${spec.name}.`,
            timestampMs: tsBase,
          },
          {
            kind: "send-message",
            id: `b-seed-${cid}`,
            timestampMs: tsBase + 800,
            streaming: false,
            message: { type: "text", content: spec.preview },
          },
        ]);
      });
    }

    // Create featured primary 1:1 Bot (`Sand-Box Live Container`)
    const createMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Sand-Box Live Container", avatarColor: "#3b82f6" },
      ownerToken,
    );
    assert.equal(createMainRes.status, 200);
    primaryAgentId = String(createMainRes.data.agent.agentId || createMainRes.data.agent.id);
    assert.equal(service.workerPool.getBoundUserForAgent(primaryAgentId), "1");

    // Seed a Host-A skill (`<agentDir>/skills/sandbox-live-audit/SKILL.md`) to verify automatic pre-turn `syncSkillsForAgent`
    const hostAgentDir = sessionStore.getAgentDir(primaryAgentId);
    const skillDir = path.join(hostAgentDir, "skills", "sandbox-live-audit");
    fs.mkdirSync(skillDir, { recursive: true });
    const skillMarkdown =
      "---\nname: Sandbox Live Audit\ndescription: Audits real Docker sand-box container\n---\nSKILL_SYNC_MARKER=OGBS_M3_SKILL_OK\n";
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillMarkdown, "utf8");

    // Upload a user attachment through `BeginGrokBotAttachmentUpload` -> `PUT /blobs/<key>` -> `CompleteGrokBotAttachmentUpload`
    const uploadText = "UPLOAD_MARKER=ZERO_SHARED_DISK_SPEC_V3\nTARGET_WORKER=worker-real-01\n";
    const uploadBytes = Buffer.from(uploadText, "utf8");

    const beginUpload = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/BeginGrokBotAttachmentUpload",
      {
        agentId: primaryAgentId,
        fileName: "../../untrusted-client/spec-input.md",
        sizeBytes: String(uploadBytes.byteLength),
      },
      ownerToken,
    );
    assert.equal(beginUpload.status, 200);
    assert.ok(beginUpload.data.put?.url?.includes("/blobs/upl-"));

    const putBlobRes = await fetch(beginUpload.data.put.url, {
      method: "PUT",
      body: uploadBytes,
    });
    assert.equal(putBlobRes.status, 200);

    const completeUpload = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CompleteGrokBotAttachmentUpload",
      { uploadToken: beginUpload.data.uploadToken },
      ownerToken,
    );
    assert.equal(completeUpload.status, 200);
    const uploadedAlias = String(completeUpload.data.alias);
    assert.ok(uploadedAlias.startsWith("/blobs/upl-"));

    // Orchestrate a full multi-step parent + `computerUse` subagent turn against the REAL Docker container!
    const messageId = "msg-m3-t4-live-01";
    const expectedStagedRemotePath = `/tmp/ogbs-uploads/${primaryAgentId}/${messageId}/spec-input.md`;
    const expectedSyncedSkillPath = "/home/box/.sand/workflows/sandbox-live-audit/SKILL.md";
    const remotePdfPath = "/home/box/sandbox-out/sandbox-audit-report.pdf";
    const remoteProbeJsonPath = "/home/box/sandbox-out/probe.json";

    let parentStep = 0;
    let subagentStep = 0;
    let observedShellToolOutput = "";
    let observedReadToolOutput = "";
    let observedParentScreenshotPng: Buffer | undefined;
    let observedBrowserToolOutput = "";
    let observedSubagentComputerPng: Buffer | undefined;
    let subagentCompleted = false;
    let finalSummarySent = false;

    openAiTurnDispatcher = async (body, _req, res) => {
      const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
      const toolNames = tools.map((t) => String(t?.function?.name ?? ""));

      // Background labeling / memory extraction requests carry no tools
      if (toolNames.length === 0) {
        writeStopSse(res, "NONE");
        return;
      }

      // Branch A: `computerUse` subagent turn (advertises `Computer` + `520daed` Playwright `browser_*` tools)
      if (toolNames.includes("Computer")) {
        subagentStep += 1;

        if (subagentStep === 1) {
          assert.ok(
            toolNames.includes("browser_navigate") || toolNames.includes("browser_run_code"),
            `computerUse subagent must advertise Playwright browser tools, got: ${toolNames.join(",")}`,
          );
          if (toolNames.includes("browser_navigate")) {
            writeToolCallSse(res, "call-sub-browser-1", "browser_navigate", {
              url: "http://127.0.0.1:19080/",
            });
          } else {
            writeToolCallSse(res, "call-sub-browser-1", "browser_run_code", {
              code: "await page.goto('http://127.0.0.1:19080/', { timeout: 10000 }); return { title: await page.title() };",
            });
          }
          return;
        }

        if (subagentStep === 2) {
          const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
          observedBrowserToolOutput = toolMsgs.map((m: any) => String(m.content ?? "")).join("\n");
          writeToolCallSse(res, "call-sub-comp-shot-1", "Computer", {
            action: "screenshot",
          });
          return;
        }

        const pngs = extractAllPngDataUrlsFromMessages(body.messages ?? []);
        if (pngs.length > 0) {
          observedSubagentComputerPng = pngs[pngs.length - 1];
        }
        subagentCompleted = true;
        writeStopSse(
          res,
          "Playwright navigated http://127.0.0.1:19080/ ('sandbox-workspace-readme') and captured X11 Computer screenshot.",
        );
        return;
      }

      // Branch B: Parent 1:1 `SandAgentRunner` turn for our explicit live container audit prompt.
      // Ignore background prewarm / memory-extraction / title-generation requests that do not carry our audit prompt.
      const serializedMessages = JSON.stringify(body.messages ?? []);
      if (!serializedMessages.includes("Audit real sand-box container worker-real-01")) {
        writeStopSse(res, "NONE");
        return;
      }

      parentStep += 1;
      const sendToolName = toolNames.includes("SendMessage") ? "SendMessage" : "SendToUser";
      const subagentToolName = toolNames.includes("Subagent") ? "Subagent" : "Task";

      if (parentStep === 1) {
        assert.ok(toolNames.includes("Shell"), "Parent runner must advertise Shell");
        assert.ok(toolNames.includes("Read"), "Parent runner must advertise Read");
        assert.ok(toolNames.includes("Screenshot"), "Parent runner must advertise Screenshot");
        assert.ok(
          toolNames.includes(subagentToolName) || toolNames.includes("GetDynamicTools"),
          `Parent runner must advertise ${subagentToolName} or GetDynamicTools, got: ${toolNames.join(",")}`,
        );

        const pdfB64 = SAMPLE_PDF_BYTES.toString("base64");
        const cmd = [
          "set -e",
          "mkdir -p /home/box/sandbox-out",
          `STAGED=$(cat ${expectedStagedRemotePath})`,
          `SKILL=$(cat ${expectedSyncedSkillPath})`,
          `printf '{"worker":"worker-real-01","bootId":"%s","fsOk":true}\\n' "$(cat /tmp/sand-box-boot-id 2>/dev/null || cat /proc/sys/kernel/random/boot_id)" > ${remoteProbeJsonPath}`,
          `printf '%s' '${pdfB64}' | base64 -d > ${remotePdfPath}`,
          `echo "CONTAINER_KERNEL=$(uname -srm)"`,
          `echo "$STAGED"`,
          `echo "$SKILL"`,
        ].join(" && ");

        writeToolCallSse(res, "call-parent-shell-1", "Shell", { command: cmd });
        return;
      }

      if (parentStep === 2) {
        const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
        observedShellToolOutput = toolMsgs.map((m: any) => String(m.content ?? "")).join("\n");
        writeParallelToolCallsSse(res, [
          {
            toolCallId: "call-parent-read-1",
            toolName: "Read",
            argsObj: {
              path: remoteProbeJsonPath,
            },
          },
          {
            toolCallId: "call-parent-shot-1",
            toolName: "Screenshot",
            argsObj: {},
          },
          {
            toolCallId: "call-parent-task-cu",
            toolName: subagentToolName,
            argsObj: {
              subagent_type: "computerUse",
              description: "Verify Playwright browser_navigate and Computer X11 screenshot",
              prompt:
                "Navigate to http://127.0.0.1:19080/ with Playwright, capture one Computer screenshot, and confirm the heading.",
            },
          },
        ]);
        return;
      }

      const toolMsgs = (body.messages ?? []).filter((m: any) => m.role === "tool");
      const combinedToolText = toolMsgs.map((m: any) => String(m.content ?? "")).join("\n");
      if (!observedReadToolOutput && combinedToolText.includes('"fsOk":')) {
        observedReadToolOutput = combinedToolText;
      }
      if (!observedParentScreenshotPng) {
        const pngs = extractAllPngDataUrlsFromMessages(body.messages ?? []);
        if (pngs.length > 0) {
          observedParentScreenshotPng = pngs[pngs.length - 1];
        } else {
          const savedMatch = /Screenshot saved to (file:\/\/\/[^\s<,]+\.(?:png|webp|jpg|jpeg))/.exec(
            combinedToolText,
          );
          if (savedMatch?.[1]) {
            const savedShotPath = fileURLToPath(savedMatch[1]);
            if (fs.existsSync(savedShotPath)) {
              observedParentScreenshotPng = fs.readFileSync(savedShotPath);
            }
          }
        }
      }

      // Wait non-blockingly on the event loop while the concurrent `computerUse` subagent finishes
      // its Playwright navigation + X11 Computer screenshot requests against `mockOpenAiServer`.
      if (!subagentCompleted) {
        await waitFor(() => subagentCompleted, 28_000, 50, "computerUse subagent completion");
      }

      if (!finalSummarySent) {
        finalSummarySent = true;
        pulledArtifactLocalPath = "pending";
        const summaryMarkdown = [
          "Real `universal:sand-box-e4c9fc7` container **`worker-real-01`** verified end-to-end (zero shared disk):",
          "",
          `- **Remote \`:1337\` / \`:1339\` Shell & FS**: Staged \`spec-input.md\` (\`ZERO_SHARED_DISK_SPEC_V3\`) & read \`${remoteProbeJsonPath}\` inside isolated container.`,
          `- **Pre-Turn \`SkillStore\` Sync**: \`${expectedSyncedSkillPath}\` (\`OGBS_M3_SKILL_OK\`) uploaded automatically.`,
          `- **X11 \`Computer\` + \`520daed\` \`Browser\`**: Multimodal PNG desktop screenshots + Playwright \`http://127.0.0.1:19080/\` (\`sandbox-workspace-readme\`) verified.`,
          `- **Cross-Host Artifact Pull**: \`${remotePdfPath}\` pulled via \`:1337\` \`downloadFile\` into Host-A \`/blobs/*\`.`,
        ].join("\n");

        writeParallelToolCallsSse(res, [
          {
            toolCallId: "call-parent-send-pdf",
            toolName: sendToolName,
            argsObj: {
              type: "attachment",
              url: `file://${remotePdfPath}`,
            },
          },
          {
            toolCallId: "call-parent-send-summary",
            toolName: sendToolName,
            argsObj: {
              type: "text",
              content: summaryMarkdown,
            },
          },
        ]);
        return;
      }

      writeStopSse(res, "Turn complete.");
    };

    const sendRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: primaryAgentId,
        messageId,
        text: "Audit real sand-box container worker-real-01: verify staged attachment, synced SKILL.md, FS Read/Write, X11 Computer screenshot, Playwright Browser page, and pull /home/box/sandbox-out/sandbox-audit-report.pdf.",
        attachmentPaths: [uploadedAlias],
        attachmentNames: ["../../untrusted-client/spec-input.md"],
      },
      ownerToken,
    );
    assert.equal(sendRes.status, 200);

    // Wait for both the pulled attachment entry and final summary text entry to settle in `ServerTranscriptLedgerDb`
    let lastObservedKinds = "";
    await waitFor(
      async () => {
        const list = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
          { agentId: primaryAgentId, limit: 100 },
          ownerToken,
        );
        const bodies = (list.data.entries ?? []).map((e: any) => decodeTranscriptBody(e.body));
        lastObservedKinds = bodies
          .map((b: any) => `${b.kind}:${b.message?.type ?? b.role ?? ""}:s=${String(b.streaming)}`)
          .join(",");
        const attEntry = bodies.find(
          (b: any) => b.kind === "send-message" && b.message?.type === "attachment",
        );
        if (attEntry?.message?.url) {
          pulledArtifactWireUrl = String(attEntry.message.url);
          const normalizedWirePath = normalizeAttachmentReadPath(pulledArtifactWireUrl);
          pulledArtifactLocalPath = resolveHostPathForAttachmentRead(
            normalizedWirePath,
            service!.config.cursorScratchDir,
          );
        }
        const textSettled = bodies.some(
          (b: any) =>
            b.kind === "send-message" &&
            b.streaming !== true &&
            b.message?.type === "text" &&
            String(b.message?.content ?? "").includes("ZERO_SHARED_DISK_SPEC_V3"),
        );
        return Boolean(attEntry) && textSettled;
      },
      30_000,
      100,
      () => `real sand-box container turn settlement (parentStep=${parentStep}, subStep=${subagentStep}, subDone=${subagentCompleted}, finalSent=${finalSummarySent}, entries=${lastObservedKinds})`,
    );

    assert.equal(
      openAiHandlerErrors.length,
      0,
      `Unexpected OpenAI handler errors: ${openAiHandlerErrors.map((e) => e.message).join("; ")}`,
    );

    // Assert 1a: `520daed` browser driver was bootstrapped inside the real container (and NOT on Host-A!)
    const driverCheck = execFileSync(
      "docker",
      ["exec", CONTAINER_NAME, "test", "-s", E4C9FC7_BROWSER_DRIVER_BOX_PATH],
      { stdio: "pipe" },
    );
    assert.ok(driverCheck !== undefined);
    assert.equal(fs.existsSync("/home/box/sandbox-out/sandbox-audit-report.pdf"), false);

    // Assert 1b: Remote Shell verified staged user upload & synced SkillStore inside container
    assert.match(observedShellToolOutput, /CONTAINER_KERNEL=Linux/);
    assert.match(observedShellToolOutput, /UPLOAD_MARKER=ZERO_SHARED_DISK_SPEC_V3/);
    assert.match(observedShellToolOutput, /SKILL_SYNC_MARKER=OGBS_M3_SKILL_OK/);

    // Assert 1c: Remote `Read` tool read `/workspace/out/probe.json` from container
    assert.match(observedReadToolOutput, /"worker":\s*"worker-real-01"/);
    assert.match(observedReadToolOutput, /"fsOk":\s*true/);

    // Assert 1d: Both parent `Screenshot` and `computerUse` `Computer` returned real X11 PNG/WebP desktop images
    assert.ok(
      observedParentScreenshotPng && observedParentScreenshotPng.byteLength > 200,
      "Parent Screenshot tool must deliver multimodal desktop image bytes to LLM",
    );
    assert.equal(
      isValidPngOrWebpImageBytes(observedParentScreenshotPng),
      true,
      "Parent Screenshot image must carry valid PNG or RIFF/WEBP header",
    );
    assert.ok(
      observedSubagentComputerPng && observedSubagentComputerPng.byteLength > 200,
      "Subagent Computer screenshot must deliver multimodal desktop image bytes to LLM",
    );
    assert.equal(
      isValidPngOrWebpImageBytes(observedSubagentComputerPng),
      true,
      "Subagent Computer screenshot must carry valid PNG or RIFF/WEBP header",
    );

    // Assert 1e: Playwright `Browser` tool navigated to live web page inside container
    assert.match(observedBrowserToolOutput, /sandbox-workspace-readme/);

    // Assert 1f: Remote container `/home/box/sandbox-out/sandbox-audit-report.pdf` was pulled into Host-A AttachmentsService
    // and published with canonical model-visible `file:///home/box/agent-data/agents/<agentId>/attachments/...` URI
    assert.ok(
      pulledArtifactWireUrl.startsWith(
        `file://${SAND_BOX_MODEL_VISIBLE_DATA_ROOT}/agents/${primaryAgentId}/attachments/`,
      ) && pulledArtifactWireUrl.endsWith(".pdf"),
      `Expected canonical model-visible attachment URI, got: ${pulledArtifactWireUrl}`,
    );
    assert.ok(
      pulledArtifactLocalPath &&
        pulledArtifactLocalPath !== "pending" &&
        fs.existsSync(pulledArtifactLocalPath),
      `Expected pulled artifact on Host-A, got: ${pulledArtifactLocalPath}`,
    );
    assert.deepEqual(fs.readFileSync(pulledArtifactLocalPath), SAMPLE_PDF_BYTES);
  });

  it("2. verifies ResolveGrokBotAttachmentReads presigned /blobs/* downloads and confined /cursor/stores AgentStoreService RPCs against the real container", async () => {
    assert.ok(service, "service must be booted");
    const baseUrl = service.listenUrl;

    // 2a. `ResolveGrokBotAttachmentReads` resolves `file://` URI, Host-A ingested path, and remote container path into signed `/blobs/*` URLs
    const resolveRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ResolveGrokBotAttachmentReads",
      {
        agentId: primaryAgentId,
        paths: [
          pulledArtifactWireUrl,
          pulledArtifactLocalPath,
          "/home/box/sandbox-out/sandbox-audit-report.pdf",
          "/home/box/sandbox-out/does-not-exist.bin",
        ],
      },
      ownerToken,
    );
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.data.reads.length, 4);
    for (const idx of [0, 1, 2]) {
      assert.ok(
        resolveRes.data.reads[idx].outcome === AttachmentReadOutcome.STORE ||
          resolveRes.data.reads[idx].outcome === "GROK_BOT_ATTACHMENT_READ_OUTCOME_STORE",
        `Expected STORE outcome for index ${idx}, got ${JSON.stringify(resolveRes.data.reads[idx])}`,
      );
      assert.equal(resolveRes.data.reads[idx].contentType, "application/pdf");
    }
    assert.ok(
      resolveRes.data.reads[3].outcome === AttachmentReadOutcome.NOT_IN_STORE ||
        resolveRes.data.reads[3].outcome === "GROK_BOT_ATTACHMENT_READ_OUTCOME_NOT_IN_STORE",
    );

    const signedBlobUrl = String(resolveRes.data.reads[0].url);
    const pdfHead = await fetch(signedBlobUrl, { method: "HEAD" });
    assert.equal(pdfHead.status, 200);
    assert.equal(pdfHead.headers.get("content-type"), "application/pdf");
    assert.equal(pdfHead.headers.get("content-length"), String(SAMPLE_PDF_BYTES.byteLength));
    assert.equal(pdfHead.headers.get("accept-ranges"), "bytes");

    const pdfRange = await fetch(signedBlobUrl, {
      headers: { Range: "bytes=0-15" },
    });
    assert.equal(pdfRange.status, 206);
    assert.equal(pdfRange.headers.get("content-type"), "application/pdf");
    assert.equal(
      pdfRange.headers.get("content-range"),
      `bytes 0-15/${SAMPLE_PDF_BYTES.byteLength}`,
    );
    assert.deepEqual(Buffer.from(await pdfRange.arrayBuffer()), SAMPLE_PDF_BYTES.subarray(0, 16));

    const pdfFetch = await fetch(signedBlobUrl);
    assert.equal(pdfFetch.status, 200);
    assert.equal(pdfFetch.headers.get("content-type"), "application/pdf");
    assert.deepEqual(Buffer.from(await pdfFetch.arrayBuffer()), SAMPLE_PDF_BYTES);

    // 2b. Unauthenticated `AgentStoreService` calls are rejected with HTTP 401 / `unauthenticated`
    const unauthStore = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ReadAgentStoreFile",
      { storeId: "home", relativePath: "architecture-notes.md" },
    );
    assert.equal(unauthStore.status, 401);

    // 2c. `AgentStoreService/ListAgentStoreDirectory` lists real container `/cursor/stores/home`
    const listDir = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ListAgentStoreDirectory",
      { storeId: "home", relativePath: "" },
      ownerToken,
    );
    assert.equal(listDir.status, 200, `ListAgentStoreDirectory failed: ${JSON.stringify(listDir.data)}`);
    assert.ok(
      listDir.data.mode === StoreDirectoryListingMode.DIRECTORY_PAGE ||
        listDir.data.mode === "AGENT_STORE_DIRECTORY_LISTING_MODE_DIRECTORY_PAGE",
    );
    assert.equal(listDir.data.listingComplete, true);
    const listedFiles = (listDir.data.files ?? []).map((f: any) => f.relPath);
    assert.ok(listedFiles.includes("architecture-notes.md"));
    assert.ok((listDir.data.subdirs ?? []).includes("metrics"));

    // 2d. `AgentStoreService/ReadAgentStoreFile` reads `/cursor/stores/home/architecture-notes.md`
    const readFile = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ReadAgentStoreFile",
      { storeId: "home", relativePath: "architecture-notes.md" },
      ownerToken,
    );
    assert.equal(readFile.status, 200);
    assert.match(String(readFile.data.content), /mode=read-only-1337/);
    assert.equal(Boolean(readFile.data.contentTruncated), false);

    // 2e. `AgentStoreService/PresignAgentStoreReads` pulls `/cursor/stores/home/metrics/q3.json` into `/blobs/*`
    const presignStore = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/PresignAgentStoreReads",
      { storeId: "home", relPaths: ["metrics/q3.json"] },
      ownerToken,
    );
    assert.equal(presignStore.status, 200);
    assert.equal(presignStore.data.instructions.length, 1);
    const q3Res = await fetch(String(presignStore.data.instructions[0].url));
    assert.equal(q3Res.status, 200);
    const q3Json = (await q3Res.json()) as { quarter: string; zeroSharedDisk: boolean };
    assert.equal(q3Json.quarter, "Q3");
    assert.equal(q3Json.zeroSharedDisk, true);
    assert.equal(
      presignStore.data.instructions[0].ifMatch,
      `"${sha256Hex('{"quarter":"Q3","sandboxLatencyMs":12,"zeroSharedDisk":true}\n')}"`,
    );

    // 2f. Lexical `../` traversal, symlink escape (`/cursor/stores/home/escape-link -> /etc/passwd`), and write RPCs fail with PermissionDenied (403)
    execFileSync(
      "docker",
      ["exec", CONTAINER_NAME, "ln", "-sf", "/etc/passwd", "/cursor/stores/home/escape-link"],
      { stdio: "pipe" },
    );

    const traversalRead = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ReadAgentStoreFile",
      { storeId: "home", relativePath: "../../etc/passwd" },
      ownerToken,
    );
    assert.equal(traversalRead.status, 403);
    assert.equal(traversalRead.data.code, "permission_denied");

    const symlinkEscapeRead = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ReadAgentStoreFile",
      { storeId: "home", relativePath: "escape-link" },
      ownerToken,
    );
    assert.equal(symlinkEscapeRead.status, 403);
    assert.equal(symlinkEscapeRead.data.code, "permission_denied");

    const symlinkEscapeList = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/ListAgentStoreDirectory",
      { storeId: "home", relativePath: "" },
      ownerToken,
    );
    assert.equal(symlinkEscapeList.status, 403);
    assert.equal(symlinkEscapeList.data.code, "permission_denied");

    const writeAttempt = await callConnectJson(
      baseUrl,
      "aiserver.v1.AgentStoreService/WriteAgentStoreDocument",
      { storeId: "home", documentId: "hack.md", source: "nope" },
      ownerToken,
    );
    assert.equal(writeAttempt.status, 403);
    assert.equal(writeAttempt.data.code, "permission_denied");
  });

  it("3. verifies EnsureSandBox same-origin endpoints, noVNC Cookie subresources, real container RFB 003.008 Websockify handshake (:6080 & :6081), and :1340 gateway allowlist", async () => {
    assert.ok(service, "service must be booted");
    const baseUrl = service.listenUrl;

    // 3a. `EnsureSandBox` returns `RUNNING (3)` with same-origin VNC, Fork-VNC, Gateway URLs and HMAC `networkToken`
    const ensureSb = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureSandBox",
      { wake: true, supportsScreenSockets: true },
      ownerToken,
    );
    assert.equal(ensureSb.status, 200);
    assert.ok(
      ensureSb.data.runState === 3 || ensureSb.data.runState === "SAND_BOX_RUN_STATE_RUNNING",
    );
    assert.equal(Boolean(ensureSb.data.vncDisabled), false);
    assert.equal(ensureSb.data.podId, WORKER_ID);
    const vncUrl = String(ensureSb.data.vncUrl);
    const forkVncBaseUrl = String(ensureSb.data.forkVncBaseUrl);
    const gatewayUrl = String(ensureSb.data.gatewayUrl);
    const networkToken = String(ensureSb.data.networkToken);

    assert.ok(
      vncUrl.startsWith(`${baseUrl}/box-vnc/${WORKER_ID}/vnc.html?`) &&
        vncUrl.includes("network_token="),
      `Expected same-origin vncUrl with network_token, got: ${vncUrl}`,
    );
    assert.equal(forkVncBaseUrl, `${baseUrl}/box-fork-vnc/${WORKER_ID}`);
    assert.equal(gatewayUrl, `${baseUrl}/box-gateway/${WORKER_ID}`);
    assert.ok(networkToken.includes("."));

    // 3b. Entry `GET vncUrl` serves real container `/usr/share/novnc/vnc.html` + HttpOnly Path-scoped cookie
    const vncHtmlRes = await fetch(vncUrl);
    assert.equal(vncHtmlRes.status, 200);
    const vncHtmlText = await vncHtmlRes.text();
    assert.match(vncHtmlText, /noVNC/i);
    const vncCookie = extractCookieValueAndAttrs(
      vncHtmlRes.headers.get("set-cookie"),
      VNC_SESSION_COOKIE_NAME,
    );
    assert.match(vncCookie.attrs, /HttpOnly/i);
    assert.match(vncCookie.attrs, new RegExp(`Path=/box-vnc/${WORKER_ID}/`));

    // Tokenless ES module subresource fetch succeeds via `Cookie` header against real container `:6080`
    const rfbJsRes = await fetch(`${baseUrl}/box-vnc/${WORKER_ID}/core/rfb.js`, {
      headers: {
        Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(vncCookie.value)}`,
      },
    });
    assert.equal(rfbJsRes.status, 200);
    const rfbJsText = await rfbJsRes.text();
    assert.match(rfbJsText, /RFB/);

    // Unauthenticated fetch without token or cookie is rejected with 401
    const unauthVnc = await fetch(`${baseUrl}/box-vnc/${WORKER_ID}/core/rfb.js`);
    assert.equal(unauthVnc.status, 401);

    // 3c. `/box-gateway/<id>/health`, `/api/ensureForeverBox`, and `/api/getForeverBoxStatus` hit real `:1340`
    const gwHealth = await fetch(`${gatewayUrl}/health`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(gwHealth.status, 200);
    const gwHealthJson = (await gwHealth.json()) as { ok: boolean };
    assert.equal(gwHealthJson.ok, true);

    // Activate `primaryAgentId` on `:1340` as well so `Grok Bot 1.17.0` embedded Computer panel sees `state: "running"` immediately!
    const gwEnsure = await fetch(`${gatewayUrl}/api/ensureForeverBox`, {
      method: "POST",
      headers: {
        "x-anyrun-network-token": networkToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: primaryAgentId }),
    });
    assert.equal(gwEnsure.status, 200);
    const gwEnsureJson = (await gwEnsure.json()) as { state: string; vncUrl: string };
    assert.equal(gwEnsureJson.state, "running");
    assert.match(gwEnsureJson.vncUrl, /\/vnc\.html/);

    const gwStatus = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: {
        "x-anyrun-network-token": networkToken,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id: primaryAgentId }),
    });
    assert.equal(gwStatus.status, 200);
    const gwStatusJson = (await gwStatus.json()) as { state: string; agentId: string };
    assert.equal(gwStatusJson.agentId, primaryAgentId);
    assert.equal(gwStatusJson.state, "running");

    // Non-allowlisted `:1340` endpoints (`/local-exec`, `/webauthn`, `/api/eval`) are strictly blocked with 403
    const gwBlockedExec = await fetch(`${gatewayUrl}/local-exec`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(gwBlockedExec.status, 403);

    const gwBlockedEval = await fetch(`${gatewayUrl}/api/eval`, {
      method: "POST",
      headers: { "x-anyrun-network-token": networkToken },
    });
    assert.equal(gwBlockedEval.status, 403);

    // 3d. Real `WS /websockify` binary `RFB 003.008` handshake on BOTH primary `:6080` and fork `:6081` (`token=2`)!
    const wsBase = baseUrl.replace(/^http:/, "ws:");
    const primaryRfbBanner = await readRfbBannerOverWebSocket(
      `${wsBase}/websockify?network_token=${encodeURIComponent(networkToken)}`,
    );
    assert.match(primaryRfbBanner, /^RFB 003\.\d{3}$/);

    const forkRfbBanner = await readRfbBannerOverWebSocket(
      `${wsBase}/websockify?token=2&network_token=${encodeURIComponent(networkToken)}`,
    );
    assert.match(forkRfbBanner, /^RFB 003\.\d{3}$/);
  });

  it("4. launches unmodified real Grok Bot 1.17.0 desktop client and captures both real sandbox tools dialogue and live embedded noVNC remote desktop panel screenshots", async () => {
    assert.ok(service, "service must be booted");
    const baseUrl = service.listenUrl;

    // Open authentic desktop software windows (`xfce4-terminal` inspecting `/workspace` & `/home/box/sandbox-out` + `thunar` file manager)
    // on the active X11 displays (`:0` primary VNC + `:1..:3`) inside the real container (strictly zero browser dashboard/status cards!).
    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        [
          "cat <<'EOF' > /tmp/workspace-terminal-session.sh",
          "#!/usr/bin/env bash",
          "cd /workspace",
          "clear",
          "printf '$ uname -srm && pwd\\n'",
          "uname -srm && pwd",
          "printf '\\n$ ls -lh /workspace /home/box/sandbox-out\\n'",
          "ls -lh /workspace /home/box/sandbox-out",
          "printf '\\n$ cat /home/box/sandbox-out/probe.json\\n'",
          "cat /home/box/sandbox-out/probe.json",
          "printf '\\n$ cat /workspace/README.md\\n'",
          "cat /workspace/README.md",
          "printf '\\nbox@worker-real-01:/workspace$ '",
          "exec sleep 3600",
          "EOF",
          "chmod 0755 /tmp/workspace-terminal-session.sh",
          "chown box:box /tmp/workspace-terminal-session.sh",
          "for d in 0 1 2 3; do",
          "  if [ -S \"/tmp/.X11-unix/X${d}\" ]; then",
          "    su - box -c \"DISPLAY=:${d} xsetroot -solid '#3b4252' >/dev/null 2>&1 || true\"",
          "    su - box -c \"DISPLAY=:${d} nohup /usr/bin/thunar /home/box/sandbox-out >/tmp/ogbs-thunar-${d}.log 2>&1 </dev/null &\" || true",
          "    sleep 0.3",
          "    su - box -c \"DISPLAY=:${d} nohup /usr/bin/xfce4-terminal --hide-menubar --geometry=78x23+24+28 --title='box@worker-real-01:/workspace' -x /tmp/workspace-terminal-session.sh >/tmp/ogbs-term-${d}.log 2>&1 </dev/null &\" || true",
          "  fi",
          "done",
        ].join("\n"),
      ],
      { stdio: "pipe" },
    );
    await sleep(1600);

    // Pin `primaryAgentId` as Main Bot (orange star) with `pinnedAgents: []` so the vertical 1:1 avatar sidebar renders cleanly
    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: primaryAgentId },
      ownerToken,
    );
    assert.equal(setMainRes.status, 200);

    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
      { pinnedAgents: { agentIds: [] }, hasSeenOnboarding: true },
      ownerToken,
    );

    const displayNum = findFreeDisplay(108, 189);
    assert.ok(
      displayNum >= 108 && displayNum <= 189,
      `Isolated Xvfb display :${displayNum} must stay within 108..189`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m3t4-${displayNum}-`);
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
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
          ["windowmove", winId, "0", "0", "windowsize", winId, "1440", "900", "windowfocus", winId],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(1300);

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
        18_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(1800);

      // Re-normalize main X11 window to 1440x900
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

      // Select top sidebar conversation row (row 0 = `Sand-Box Live Container`)
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      // Wait for real Grok Bot 1.17.0 client to resolve `sandbox-audit-report.pdf` via ResolveGrokBotAttachmentReads (200 OK)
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
        8_000,
        120,
        "Grok Bot 1.17.0 attachment read resolution (ResolveGrokBotAttachmentReads 200 OK)",
      );
      await sleep(1600);

      // Screenshot 1: `m3-t4-grokbot-117-sandbox-tools.png` (1:1 avatar + Main Bot star + live container tools & pulled PDF dialogue)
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
          SCREENSHOT_SANDBOX_TOOLS,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_SANDBOX_TOOLS), true);
      const toolsShotStat = fs.statSync(SCREENSHOT_SANDBOX_TOOLS);
      assert.ok(
        toolsShotStat.size > 40 * 1024,
        `Expected real client screenshot > 40KB, got ${toolsShotStat.size}`,
      );

      // Open the docked right-hand Details (`info-pane`) panel inside Grok Bot 1.17.0 via native Linux shortcut `Ctrl+Alt+B`,
      // then click the `Computer -> Bot's computer (Awake)` row (`paneKey="bot-computer"`) to mount `BoxDesktopModal` (`<webview class="sand-box-vnc">`)!
      execFileSync("/usr/bin/xdotool", ["windowfocus", "--sync", winId, "key", "ctrl+alt+b"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(950);

      const hasClientVncHttp200 = () =>
        service!
          .httpServer.getRecordedRequests()
          .slice(recordedOffset)
          .some(
            (r) =>
              (r.url.startsWith(`/box-vnc/${WORKER_ID}/`) ||
                r.url.startsWith(`/box-fork-vnc/${WORKER_ID}/`)) &&
              r.statusCode === 200,
          );

      const hasClientVncWsUpgrade101 = () =>
        service!
          .httpServer.getRecordedRequests()
          .slice(recordedOffset)
          .some(
            (r) =>
              r.method === "UPGRADE" &&
              (r.url.startsWith("/websockify") ||
                r.url.startsWith(`/box-vnc/${WORKER_ID}/`) ||
                r.url.startsWith(`/box-fork-vnc/${WORKER_ID}/`)) &&
              r.statusCode === 101,
          );

      const isClientVncProxyTrace = (r: {
        readonly method: string;
        readonly url: string;
        readonly statusCode: number;
      }): boolean => {
        if (
          r.method === "UPGRADE" &&
          (r.url.startsWith("/websockify") ||
            r.url.startsWith(`/box-vnc/${WORKER_ID}/`) ||
            r.url.startsWith(`/box-fork-vnc/${WORKER_ID}/`)) &&
          r.statusCode === 101
        ) {
          return true;
        }
        return (
          (r.url.startsWith(`/box-vnc/${WORKER_ID}/`) ||
            r.url.startsWith(`/box-fork-vnc/${WORKER_ID}/`)) &&
          r.statusCode === 200
        );
      };

      for (const clickY of [482, 474, 492, 462, 506]) {
        if (hasClientVncHttp200()) break;
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", "1250", String(clickY), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
        await sleep(800);
      }

      let vncLoadedOk = false;
      try {
        await waitFor(
          () => hasClientVncHttp200() && hasClientVncWsUpgrade101(),
          12_000,
          150,
          "embedded noVNC HTTP 200 + WebSocket 101 UPGRADE via Bot's computer row",
        );
        vncLoadedOk = true;
      } catch {
        vncLoadedOk = hasClientVncHttp200() || hasClientVncWsUpgrade101();
      }

      // Park cursor neutrally outside tooltips and let `<webview class="sand-box-vnc">` render full RFB desktop frame from `:0`
      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(3200);

      // Screenshot 2: `m3-t4-grokbot-117-embedded-novnc.png` (Left sidebar + Middle chat + Right live embedded noVNC sandbox desktop!)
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
          SCREENSHOT_EMBEDDED_NOVNC,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_EMBEDDED_NOVNC), true);
      const novncShotStat = fs.statSync(SCREENSHOT_EMBEDDED_NOVNC);
      assert.ok(
        novncShotStat.size > 40 * 1024,
        `Expected embedded noVNC client screenshot > 40KB, got ${novncShotStat.size}`,
      );
      assert.equal(
        vncLoadedOk,
        true,
        `Expected Grok Bot 1.17.0 to connect embedded noVNC via BoxVncGatewayProxy (seen=${JSON.stringify(
          service.httpServer
            .getRecordedRequests()
            .slice(recordedOffset)
            .map((r) => `${r.method} ${r.url.split("?")[0]} -> ${r.statusCode}`)
            .slice(-30),
        )})`,
      );

      // Confirm real Grok Bot 1.17.0 client hit ResolveGrokBotAttachmentReads, /blobs/*, EnsureSandBox, /box-gateway/*, and live BoxVncGatewayProxy stream!
      const clientReqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
      const attachmentTrace = clientReqs
        .filter(
          (r) =>
            r.url.includes("ResolveGrokBotAttachmentReads") ||
            r.url.includes("ReadGrokBotAgentAttachmentChunk") ||
            r.url.startsWith("/blobs/"),
        )
        .map((r) => `${r.method} ${r.url.split("?")[0]} -> ${r.statusCode}`);
      console.log("[M3-T4 Client Attachment & Blob Trace]", attachmentTrace);

      assert.equal(
        clientReqs.some(
          (r) => r.url.includes("ResolveGrokBotAttachmentReads") && r.statusCode === 200,
        ),
        true,
        `Real Grok Bot 1.17.0 client must call ResolveGrokBotAttachmentReads (200 OK), trace=${JSON.stringify(attachmentTrace)}`,
      );
      const clientBlobReqs = clientReqs.filter((r) => r.url.startsWith("/blobs/"));
      assert.equal(
        clientBlobReqs.every((r) => r.statusCode === 200 || r.statusCode === 206),
        true,
        `Real Grok Bot 1.17.0 client /blobs/* requests must all succeed (200/206), trace=${JSON.stringify(attachmentTrace)}`,
      );
      assert.equal(
        clientReqs.some((r) => r.url.includes("EnsureSandBox") && r.statusCode === 200),
        true,
        "Real Grok Bot 1.17.0 client must call EnsureSandBox (200 OK)",
      );
      assert.equal(
        clientReqs.some((r) => r.url.startsWith(`/box-gateway/${WORKER_ID}/`) && r.statusCode === 200),
        true,
        "Real Grok Bot 1.17.0 client must query /box-gateway/<id>/* (200 OK)",
      );
      assert.equal(
        clientReqs.some(isClientVncProxyTrace),
        true,
        "Real Grok Bot 1.17.0 client must connect embedded noVNC via BoxVncGatewayProxy (101 UPGRADE / 200 OK)",
      );

      const unexpected5xx = clientReqs.filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Real Grok Bot 1.17.0 client hit unexpected 5xx responses: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      if (fs.existsSync(clientTmp)) {
        fs.rmSync(clientTmp, { recursive: true, force: true });
      }
    }
  });
});
