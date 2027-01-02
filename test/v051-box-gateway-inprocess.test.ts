import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket from "ws";

import {
  createDetachedSandContext,
} from "../src/ogbs/box/remote-worker-sand-box.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import {
  ALLOWED_BOX_GATEWAY_SUBPATHS,
  VNC_SESSION_COOKIE_NAME,
  createOpenSandHostGatewayBackend,
  type InProcessBoxGatewayBackend,
} from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_OUT_PATH =
  "/home/box/.openclaw/workspace/OpenGrokBotService/artifacts/screenshots/v0.5.1/v051-f2-computer-status-grokbot-117.png";

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
  21337, 21338, 21339, 21340, 26080, 26081,
]);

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

async function cdpEvalPage<T = any>(cdpPort: number, expression: string): Promise<T | undefined> {
  try {
    const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    if (!targetsRes.ok) return undefined;
    const targets = (await targetsRes.json()) as Array<{
      type?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page =
      targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
      targets.find((t) => Boolean(t.webSocketDebuggerUrl));
    if (!page?.webSocketDebuggerUrl) return undefined;

    return await new Promise<T | undefined>((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl!);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(undefined);
      }, 3000);

      ws.on("open", () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: {
              expression,
              returnByValue: true,
              awaitPromise: true,
            },
          }),
        );
      });
      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw));
          if (msg.id === 1) {
            clearTimeout(timer);
            try {
              ws.close();
            } catch {}
            resolve(msg.result?.result?.value as T | undefined);
          }
        } catch {
          clearTimeout(timer);
          try {
            ws.close();
          } catch {}
          resolve(undefined);
        }
      });
      ws.on("error", () => {
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  } catch {
    return undefined;
  }
}

async function allocateHighLoopbackPorts(count: number): Promise<number[]> {
  const chosen: number[] = [];
  const used = new Set<number>(FORBIDDEN_HOST_PORTS);

  for (let candidate = 25100; candidate <= 29850 && chosen.length < count; candidate++) {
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
    throw new Error(`Failed to allocate ${count} free high loopback ports`);
  }
  return chosen;
}

async function isTcpPortListening(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function mintHs256UserJwt(jwtSecret: string, userId: number, ttlSec = 3600): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadB64 = Buffer.from(
    JSON.stringify({
      userId,
      sub: `github|user_${userId}`,
      auth_id: `github|user_${userId}`,
      email: `user${userId}@local.internal`,
      iat: nowSec,
      exp: nowSec + ttlSec,
    }),
    "utf8",
  ).toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${headerB64}.${payloadB64}`, "utf8")
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sigB64}`;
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

describe("V051-F2: Authoritative In-Process /box-gateway/<worker_id>/* Without :1340 sand-host", () => {
  const ADMIN_PASSWORD = "v051-f2-admin-password-2027";
  const JWT_SECRET = "v051-f2-jwt-secret-key-with-high-entropy-0123456789";
  const WORKER_ID = "worker-inproc-01";
  const TENANT_B_WORKER_ID = "worker-offline-b";
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer_v051_f2_${crypto.randomBytes(12).toString("hex")}`;
  const CONTAINER_NAME = `ogbs-v051-f2-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

  let tmpRoot = "";
  let p1337 = 0;
  let p1339 = 0;
  let pDead1340 = 0;
  let p6080 = 0;
  let p6081 = 0;
  let pDeadB1337 = 0;
  let pDeadB1339 = 0;
  let pDeadB1340 = 0;
  let pDeadB6080 = 0;
  let pDeadB6081 = 0;
  let containerStarted = false;

  let service: RunningOpenGrokBotService | undefined;
  let gatewayBackend: InProcessBoxGatewayBackend | undefined;
  let ownerToken = "";
  let tenantBToken = "";
  let primaryAgentId = "";
  let secondaryAgentId = "";

  const removeTestContainerSafe = () => {
    try {
      execFileSync("docker", ["rm", "-f", CONTAINER_NAME], { stdio: "ignore" });
    } catch {}
  };

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f2-"));

    const ports = await allocateHighLoopbackPorts(10);
    [
      p1337,
      p1339,
      pDead1340,
      p6080,
      p6081,
      pDeadB1337,
      pDeadB1339,
      pDeadB1340,
      pDeadB6080,
      pDeadB6081,
    ] = ports as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    for (const p of ports) {
      assert.equal(
        FORBIDDEN_HOST_PORTS.has(p),
        false,
        `Port ${p} must never touch reserved host ports`,
      );
    }

    // Start real `universal:sand-box-e4c9fc7` container with `SAND_SUPERVISOR_ENABLED=0`
    // and WITHOUT publishing `:1340` at all (simulating default `sand-box-latest` deployment).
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
        `127.0.0.1:${p6080}:6080`,
        "-p",
        `127.0.0.1:${p6081}:6081`,
        "-e",
        "SAND_SUPERVISOR_ENABLED=0",
        "-e",
        "SAND_BOX_AUTO_UPDATE=0",
        "-e",
        `SAND_EXEC_PEER_TOKEN=${EXEC_PEER_TOKEN}`,
        "-e",
        `EXEC_DAEMON_AUTH_TOKEN=${EXEC_TOKEN}`,
        "-e",
        "SAND_BOX_SCRIPT_SYNC_DISABLED=1",
        "-e",
        "SAND_ISOLATED_DEPLOYMENT=1",
        "-e",
        "SAND_USER_NON_ROOT=1",
        "-e",
        "GROK_BOT_INPLACE_UPDATES=0",
        "-e",
        "SAND_EGRESS_TUNNEL_ENABLED=0",
        "-e",
        "SAND_DISABLE_TELEMETRY=1",
        SANDBOX_DOCKER_IMAGE,
      ],
      { stdio: "pipe" },
    );
    containerStarted = true;

    // Wait for `:1337`, `:1339`, `:6080`, and `:6081` while verifying `:1340` is completely closed
    await waitFor(
      async () => {
        try {
          const pingInit = {
            method: "POST",
            headers: {
              Authorization: `Bearer ${EXEC_TOKEN}`,
              "x-exec-daemon-peer-token": EXEC_PEER_TOKEN,
              "Content-Type": "application/proto",
              "Connect-Protocol-Version": "1",
            },
            body: new Uint8Array(0),
          };
          const [ping1337, ping1339, vnc6080, vnc6081] = await Promise.all([
            fetch(`http://127.0.0.1:${p1337}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p6080}/vnc.html`),
            fetch(`http://127.0.0.1:${p6081}/vnc.html`),
          ]);
          return (
            ping1337.status === 200 &&
            ping1339.status === 200 &&
            vnc6080.status === 200 &&
            vnc6081.status === 200
          );
        } catch {
          return false;
        }
      },
      35_000,
      250,
      `real sand-box container (${CONTAINER_NAME}) :1337/:1339/:6080/:6081 readiness without :1340`,
    );

    // Prove `:1340` is neither listening on mapped host port `pDead1340` nor inside the container
    assert.equal(
      await isTcpPortListening("127.0.0.1", pDead1340),
      false,
      `gatewayPort ${pDead1340} must remain unlistening on host`,
    );
    const inContainer1340Check = execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        "if (exec 3<>/dev/tcp/127.0.0.1/1340) 2>/dev/null; then echo OPEN; else echo CLOSED; fi",
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(
      inContainer1340Check,
      "CLOSED",
      "Container internal :1340 sand-host must NOT be running when SAND_SUPERVISOR_ENABLED=0",
    );

    const workersJson = JSON.stringify([
      {
        workerId: WORKER_ID,
        host: "127.0.0.1",
        execPort: p1337,
        windowRouterPort: p1339,
        gatewayPort: pDead1340,
        vncPort: p6080,
        forkVncPort: p6081,
        execToken: EXEC_TOKEN,
        execPeerToken: EXEC_PEER_TOKEN,
        gatewayToken: "unused-dead-1340-token",
      },
      {
        workerId: TENANT_B_WORKER_ID,
        host: "127.0.0.1",
        execPort: pDeadB1337,
        windowRouterPort: pDeadB1339,
        gatewayPort: pDeadB1340,
        vncPort: pDeadB6080,
        forkVncPort: pDeadB6081,
        execToken: EXEC_TOKEN,
        gatewayToken: "unused-dead-b-token",
      },
    ]);

    const config = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "ogbs-data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      SANDBOX_WORKERS_JSON: workersJson,
    });

    service = await bootOpenGrokBotService(config, {
      userComputerHeartbeatMs: 200,
    });

    // Attach the authoritative in-process `/box-gateway/<worker_id>/*` controller
    gatewayBackend = createOpenSandHostGatewayBackend({
      host: service.host,
      config: service.config,
      workerPool: service.workerPool,
      probeTimeoutMs: 1_200,
      probeCacheTtlMs: 250,
    });
    service.httpServer.attachInProcessGateway(gatewayBackend);

    ownerToken = await loginModeAPkce(service.listenUrl, ADMIN_PASSWORD);
    tenantBToken = mintHs256UserJwt(JWT_SECRET, 2);

    // Deterministically bind User 1 -> WORKER_ID (`worker-inproc-01`) and User 2 -> TENANT_B_WORKER_ID (`worker-offline-b`)
    const leaseA = service.workerPool.buildEnsureSandBoxEndpoints({
      userId: 1,
      publicBaseUrl: service.listenUrl,
    });
    assert.equal(leaseA.worker.workerId, WORKER_ID);

    const leaseB = service.workerPool.buildEnsureSandBoxEndpoints({
      userId: 2,
      publicBaseUrl: service.listenUrl,
    });
    assert.equal(leaseB.worker.workerId, TENANT_B_WORKER_ID);
  });

  after(async () => {
    try {
      await service?.shutdown();
    } catch {}
    if (containerStarted) {
      removeTestContainerSafe();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. serves all 9 /box-gateway/<worker_id>/* routes authoritatively in-process with :1340 disabled, enforces 401/403 RBAC, reports dead :1337 as 502, and prevents window token split-brain", async () => {
    assert.ok(service, "service must be booted");
    assert.ok(gatewayBackend, "inProcessGateway must be attached");
    const baseUrl = service.listenUrl;

    // Seed companion conversations + primary Main Bot + secondary Bot for multi-window & computerUse checks
    const sessionStore = (service.host.extensions as any).api("session").store;
    const companionSpecs = [
      {
        name: "In-Process Gateway Authority",
        color: "#06b6d4",
        preview: "All 9 /box-gateway/* routes answered by control-plane SandHost without :1340.",
      },
      {
        name: "Zero Split-Brain Seats",
        color: "#10b981",
        preview: "Single SharedDesktopSandBox owns /tmp/sand-window-tokens.d/<display>.",
      },
      {
        name: "Fork VNC :6081 TokenFile",
        color: "#8b5cf6",
        preview: "Display :2 routed over /box-fork-vnc/* and /websockify?token=2.",
      },
      {
        name: "Live :1337 Health Probe",
        color: "#f59e0b",
        preview: "ControlService/Ping micro-cached probe tracks real worker reachability.",
      },
      {
        name: "Strict Multi-Tenant RBAC",
        color: "#ec4899",
        preview: "Cross-tenant worker/agent access & non-allowlisted paths rejected 401/403.",
      },
    ];

    let tsBase = Date.now() - 35_000;
    for (const spec of companionSpecs) {
      const created = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: spec.name, avatarColor: spec.color },
        ownerToken,
      );
      assert.equal(created.status, 200);
      const cid = String(created.data.agent.agentId || created.data.agent.id);
      tsBase += 2_500;
      await sessionStore.withAgentDb(cid, async (db: any) => {
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: `u-seed-${cid}`,
            role: "user",
            content: `Verify ${spec.name}.`,
            timestampMs: tsBase,
          },
          {
            kind: "send-message",
            id: `b-seed-${cid}`,
            timestampMs: tsBase + 600,
            streaming: false,
            message: { type: "text", content: spec.preview },
          },
        ]);
      });
    }

    const createdPrimary = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "V051 In-Process Computer", avatarColor: "#3b82f6" },
      ownerToken,
    );
    assert.equal(createdPrimary.status, 200);
    primaryAgentId = String(createdPrimary.data.agent.agentId || createdPrimary.data.agent.id);

    await sessionStore.withAgentDb(primaryAgentId, async (db: any) => {
      const nowMs = Date.now() - 4_000;
      db.appendTranscriptEntries([
        {
          kind: "message",
          id: `u-main-${primaryAgentId}`,
          role: "user",
          content: "Check Bot's computer reachability when container :1340 sand-host is disabled.",
          timestampMs: nowMs,
        },
        {
          kind: "send-message",
          id: `b-main-${primaryAgentId}`,
          timestampMs: nowMs + 700,
          streaming: false,
          message: {
            type: "text",
            content:
              "Container :1340 is disabled (SAND_SUPERVISOR_ENABLED=0). Control-plane BoxVncGatewayProxy is answering /box-gateway/* directly in-process via :1337/:1339/:6080/:6081.",
          },
        },
      ]);
    });

    const createdSecondary = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Secondary Fork Agent", avatarColor: "#14b8a6" },
      ownerToken,
    );
    assert.equal(createdSecondary.status, 200);
    secondaryAgentId = String(
      createdSecondary.data.agent.agentId || createdSecondary.data.agent.id,
    );

    const createdTenantBAgent = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Tenant B Private Agent", avatarColor: "#ef4444" },
      tenantBToken,
    );
    assert.equal(createdTenantBAgent.status, 200);
    const tenantBAgentId = String(
      createdTenantBAgent.data.agent.agentId || createdTenantBAgent.data.agent.id,
    );

    // EnsureSandBox returns same-origin `/box-gateway/worker-inproc-01` + `networkToken`
    const ensureSbRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureSandBox",
      {},
      ownerToken,
    );
    assert.equal(ensureSbRes.status, 200);
    const gatewayUrl = String(ensureSbRes.data.gatewayUrl);
    const networkToken = String(ensureSbRes.data.networkToken);
    assert.equal(gatewayUrl, `${baseUrl}/box-gateway/${WORKER_ID}`);
    assert.ok(networkToken.length > 20);

    const gwHeaders = {
      "x-anyrun-network-token": networkToken,
      "Content-Type": "application/json",
    };

    // --- Security & RBAC boundaries (401 / 403) ---
    assert.equal(ALLOWED_BOX_GATEWAY_SUBPATHS.size, 9);

    const unauthRes = await fetch(`${gatewayUrl}/health`);
    assert.equal(unauthRes.status, 401, "Unauthenticated request must return 401");

    const cookieOnlyRes = await fetch(`${gatewayUrl}/api/getHostSettings`, {
      method: "POST",
      headers: {
        Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(networkToken)}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(cookieOnlyRes.status, 401, "Cookie-only auth must never be accepted on /box-gateway/*");

    const crossTenantWorkerRes = await fetch(
      `${baseUrl}/box-gateway/${TENANT_B_WORKER_ID}/health`,
      { headers: { Authorization: `Bearer ${ownerToken}` } },
    );
    assert.equal(crossTenantWorkerRes.status, 403, "Cross-tenant worker access must return 403");

    const crossTenantAgentRes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: tenantBAgentId }),
    });
    assert.equal(crossTenantAgentRes.status, 403, "Cross-tenant agent status query must return 403");

    for (const forbiddenSubpath of [
      "/local-exec",
      "/local-exec/requests",
      "/webauthn/requests",
      "/api/eval",
      "/api/syncUserSecrets",
      "/../health",
    ]) {
      const blocked = await fetch(`${gatewayUrl}${forbiddenSubpath}`, {
        method: "POST",
        headers: gwHeaders,
        body: "{}",
      });
      assert.equal(
        blocked.status,
        403,
        `Non-allowlisted subpath ${forbiddenSubpath} must be blocked with 403`,
      );
    }

    // --- Honest unreachable reporting when a worker's `:1337` is genuinely down ---
    const deadWorkerHealth = await fetch(
      `${baseUrl}/box-gateway/${TENANT_B_WORKER_ID}/health`,
      { headers: { Authorization: `Bearer ${tenantBToken}` } },
    );
    assert.equal(
      deadWorkerHealth.status,
      502,
      "Worker with unreachable :1337 must honestly report 502 instead of fake healthy",
    );

    // --- Route 1/9: `GET /health` ---
    const healthRes = await fetch(`${gatewayUrl}/health`, { headers: gwHeaders });
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.equal(typeof healthJson.pid, "number");
    assert.equal(typeof healthJson.isBusy, "boolean");
    assert.equal(typeof healthJson.startedAt, "number");

    // --- Route 2/9 & 3/9: `GET /events` (SSE) + `POST /events/echo` ---
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${gatewayUrl}/events?channels=forever-box`, {
      headers: {
        "x-anyrun-network-token": networkToken,
        Accept: "text/event-stream",
      },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/i);

    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseTranscript = "";
    const ssePump = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseTranscript += decoder.decode(value, { stream: true });
        }
      } catch {
        // Expected on abort
      }
    })();

    await waitFor(
      () => sseTranscript.includes("retry: 1000") && sseTranscript.includes(":ping"),
      5_000,
      30,
      "initial SSE retry + :ping frame on in-process /events",
    );

    const badEchoRes = await fetch(`${gatewayUrl}/events/echo?nonce=bad_nonce!`, {
      method: "POST",
      headers: gwHeaders,
    });
    assert.equal(badEchoRes.status, 400);

    const echoNonce = "v051-echo-check-42";
    const echoRes = await fetch(`${gatewayUrl}/events/echo?nonce=${echoNonce}`, {
      method: "POST",
      headers: gwHeaders,
    });
    assert.equal(echoRes.status, 200);
    assert.deepEqual(await echoRes.json(), { ok: true, streams: 1 });
    await waitFor(
      () => sseTranscript.includes(`:echo ${echoNonce}`),
      5_000,
      30,
      "SSE :echo comment frame delivery",
    );

    // --- Route 4/9: `POST /api/getForeverBoxStatus` (before ensure -> 1:1 official `absent` / `Asleep`, `vncUrl: null`) ---
    const preEnsureStatusRes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: primaryAgentId }),
    });
    assert.equal(preEnsureStatusRes.status, 200);
    assert.equal(preEnsureStatusRes.headers.get("x-sand-mint-dedupe"), "1");
    const preEnsureStatus = (await preEnsureStatusRes.json()) as {
      agentId: string;
      state: string;
      vncUrl: string | null;
      windows?: Array<{ windowIndex: number; vncUrl: string }>;
      handoff: null;
      imageUpdateAvailable: boolean;
      hostVersion: string;
      hostUpdateAvailable: boolean;
    };
    assert.equal(preEnsureStatus.agentId, primaryAgentId);
    assert.equal(preEnsureStatus.state, "absent");
    assert.equal(preEnsureStatus.vncUrl, null);
    assert.equal(preEnsureStatus.windows, undefined);
    assert.equal(preEnsureStatus.handoff, null);
    assert.equal(preEnsureStatus.imageUpdateAvailable, false);
    assert.equal(preEnsureStatus.hostVersion, "1893b61");
    assert.equal(preEnsureStatus.hostUpdateAvailable, false);

    // Also verify `{ args: { id } }` envelope compatibility on `getForeverBoxStatus`
    const wrappedArgsStatusRes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ args: { id: primaryAgentId } }),
    });
    assert.equal(wrappedArgsStatusRes.status, 200);
    assert.equal(((await wrappedArgsStatusRes.json()) as any).state, "absent");

    // --- Route 5/9: `POST /api/ensureForeverBox` (allocates fork display >= 2 via control-plane SharedDesktopSandBox) ---
    const ensureBoxRes = await fetch(`${gatewayUrl}/api/ensureForeverBox`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: primaryAgentId }),
    });
    assert.equal(ensureBoxRes.status, 200);
    const ensuredStatus = (await ensureBoxRes.json()) as {
      agentId: string;
      state: string;
      vncUrl: string;
      windows: Array<{ windowIndex: number; vncUrl: string }>;
      imageUpdateAvailable: boolean;
      handoff: null;
      hostVersion: string;
      hostUpdateAvailable: boolean;
    };
    assert.equal(ensuredStatus.agentId, primaryAgentId);
    assert.equal(ensuredStatus.state, "running");
    assert.equal(ensuredStatus.imageUpdateAvailable, false);
    assert.equal(ensuredStatus.handoff, null);
    assert.equal(ensuredStatus.hostVersion, "1893b61");
    assert.equal(ensuredStatus.hostUpdateAvailable, false);
    const assignedWin = service.routingSandBox!.getAgentWindowIndex(primaryAgentId);
    assert.ok(
      typeof assignedWin === "number" && assignedWin >= 2,
      `Expected primaryAgentId to receive dedicated fork display >= 2, got ${String(assignedWin)}`,
    );
    assert.ok(
      ensuredStatus.vncUrl.startsWith(`${baseUrl}/box-fork-vnc/${WORKER_ID}/vnc.html?`),
      `Expected fork VNC URL for display :${assignedWin}, got ${ensuredStatus.vncUrl}`,
    );
    assert.equal(
      ensuredStatus.windows.some((w) => w.windowIndex === 1),
      false,
      "Forked agent windows array must never leak shared primary windowIndex: 1",
    );
    assert.equal(ensuredStatus.windows.length, 1);
    assert.ok(
      ensuredStatus.windows.some(
        (w) =>
          w.windowIndex === assignedWin &&
          w.vncUrl.includes(`/box-fork-vnc/${WORKER_ID}/vnc.html`) &&
          decodeURIComponent(w.vncUrl).includes(`token=${assignedWin}`),
      ),
    );

    const postEnsureStatusRes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: primaryAgentId }),
    });
    assert.equal(postEnsureStatusRes.status, 200);
    const postEnsureStatus = (await postEnsureStatusRes.json()) as typeof ensuredStatus;
    assert.equal(postEnsureStatus.state, "running");
    assert.equal(postEnsureStatus.vncUrl, ensuredStatus.vncUrl);
    assert.deepEqual(postEnsureStatus.windows, ensuredStatus.windows);

    // Live SSE `forever-box` event must also carry rewritten same-origin VNC URLs
    await waitFor(
      () =>
        sseTranscript.includes('"channel":"forever-box"') &&
        sseTranscript.includes(`/box-fork-vnc/${WORKER_ID}/vnc.html`),
      5_000,
      40,
      "SSE forever-box broadcast with rewritten same-origin VNC URL",
    );

    // Allocate a second agent to confirm multi-agent fork displays (:2, :3) & `:6081` websockify RFB handshakes
    const ensureSecondaryRes = await fetch(`${gatewayUrl}/api/ensureForeverBox`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: secondaryAgentId }),
    });
    assert.equal(ensureSecondaryRes.status, 200);
    const secondaryWin = service.routingSandBox!.getAgentWindowIndex(secondaryAgentId);
    assert.ok(
      typeof secondaryWin === "number" && secondaryWin >= 2 && secondaryWin !== assignedWin,
      `Expected distinct fork display for secondaryAgentId, got ${String(secondaryWin)} (primary=${assignedWin})`,
    );

    // --- Route 6/9: `POST /api/setScreenSeat` (human viewer reservation + release without touching window tokens) ---
    const tokenInContainerBeforeSeat = execFileSync(
      "docker",
      ["exec", CONTAINER_NAME, "cat", `/tmp/sand-window-tokens.d/${assignedWin}`],
      { encoding: "utf8" },
    ).trim();
    assert.ok(tokenInContainerBeforeSeat.length > 0);

    const reservationId = crypto.randomUUID();
    const acquireSeatRes = await fetch(`${gatewayUrl}/api/setScreenSeat`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ boxId: primaryAgentId, id: `+control:${reservationId}` }),
    });
    assert.equal(acquireSeatRes.status, 200);
    assert.equal(await acquireSeatRes.json(), false);
    assert.equal(gatewayBackend.getActiveScreenSeats?.(WORKER_ID).length, 1);

    const releaseSeatRes = await fetch(`${gatewayUrl}/api/setScreenSeat`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ boxId: primaryAgentId, id: `-control:${reservationId}` }),
    });
    assert.equal(releaseSeatRes.status, 200);
    assert.equal(await releaseSeatRes.json(), false);
    assert.equal(gatewayBackend.getActiveScreenSeats?.(WORKER_ID).length, 0);

    // --- Route 7/9: `POST /api/handBackForeverBox` ---
    const handBackRes = await fetch(`${gatewayUrl}/api/handBackForeverBox`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: primaryAgentId, trigger: "button" }),
    });
    assert.equal(handBackRes.status, 200);
    assert.equal(await handBackRes.json(), null);

    // --- Route 8/9 & 9/9: `POST /api/getHostSettings` & `POST /api/setHostSettings` (tenant-isolated) ---
    const getSettingsRes = await fetch(`${gatewayUrl}/api/getHostSettings`, {
      method: "POST",
      headers: gwHeaders,
      body: "{}",
    });
    assert.equal(getSettingsRes.status, 200);
    const initialSettings = (await getSettingsRes.json()) as Record<string, any>;
    assert.equal(initialSettings.localToolPermission, "ask");
    assert.equal(typeof initialSettings.webauthnProxyEnabled, "boolean");
    assert.ok(Array.isArray(initialSettings.mcpBoxServers));

    const setSettingsRes = await fetch(`${gatewayUrl}/api/setHostSettings`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({
        localToolPermission: "always",
        userTimeZone: "Asia/Shanghai",
        mcpBoxServers: ["playwright-box"],
        hasSeenOnboarding: true,
      }),
    });
    assert.equal(setSettingsRes.status, 200);
    const updatedSettings = (await setSettingsRes.json()) as Record<string, any>;
    assert.equal(updatedSettings.localToolPermission, "always");
    assert.equal(updatedSettings.userTimeZone, "Asia/Shanghai");
    assert.deepEqual(updatedSettings.mcpBoxServers, ["playwright-box"]);
    assert.equal(updatedSettings.hasSeenOnboarding, true);

    // Tenant B's `getHostSettings` must NOT see Tenant A's `mcpBoxServers` or `localToolPermission`
    const tenantBSettingsRes = await fetch(
      `${baseUrl}/box-gateway/${TENANT_B_WORKER_ID}/api/getHostSettings`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tenantBToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      },
    );
    assert.equal(tenantBSettingsRes.status, 200);
    const tenantBSettings = (await tenantBSettingsRes.json()) as Record<string, any>;
    assert.equal(tenantBSettings.localToolPermission, "ask");
    assert.deepEqual(tenantBSettings.mcpBoxServers, []);

    // Close SSE stream cleanly
    sseAbort.abort();
    await ssePump;

    // --- Zero Split-Brain Verification: window owner token unchanged, :1339 router accepts owner token, & computerUse succeeds! ---
    const tokenInContainerAfter = execFileSync(
      "docker",
      ["exec", CONTAINER_NAME, "cat", `/tmp/sand-window-tokens.d/${assignedWin}`],
      { encoding: "utf8" },
    ).trim();
    const remoteBox = service.routingSandBox!.remoteBoxForAgent(primaryAgentId);
    const controlPlaneCachedToken = remoteBox.getCachedForkWindowOwnerToken(assignedWin);
    assert.equal(tokenInContainerAfter, tokenInContainerBeforeSeat);
    assert.equal(controlPlaneCachedToken, tokenInContainerAfter);

    const forkEndpoint = remoteBox.forkRouterEndpoint(assignedWin);
    const routerPingRes = await fetch(
      `http://${forkEndpoint.host}:${forkEndpoint.port}/agent.v1.ControlService/Ping`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${forkEndpoint.authToken}`,
          "Content-Type": "application/proto",
          "Connect-Protocol-Version": "1",
          ...(forkEndpoint.headers ?? {}),
        },
        body: new Uint8Array(0),
      },
    );
    assert.equal(
      routerPingRes.status,
      200,
      `:1339 sand-window-router must accept control-plane owner token for display :${assignedWin}`,
    );

    const readyConn = await service.routingSandBox!.ensureReady(
      createDetachedSandContext("v051-f2-split-brain-verify"),
      primaryAgentId,
    );
    assert.equal(
      (readyConn as any).windowIndex,
      assignedWin,
      "SharedDesktopSandBox must stay bound to fork window without falling back to gateComputerUse",
    );

    const cuExecutor = (readyConn.remoteAccessor as any).get(
      (portedCore as any).computerUseExecutorResource,
    );
    assert.ok(cuExecutor, "computerUseExecutorResource must be available on fork window");
    const cuRes = await cuExecutor.execute(
      createDetachedSandContext("v051-f2-cu-screenshot"),
      {
        toolCallId: "v051-f2-cu-1",
        actions: [{ action: { case: "screenshot", value: {} } }],
      },
    );
    assert.equal(
      cuRes?.result?.case,
      "success",
      `Expected computerUse screenshot over :1339 to succeed without "All screens on the shared computer are in use", got ${JSON.stringify(cuRes)}`,
    );

    // Verify both primary `:6080` and fork `:6081` (`display = assignedWin` & `secondaryWin`) WebSocket RFB handshakes!
    const wsBase = baseUrl.replace(/^http:/, "ws:");
    const rfbPrimary = await readRfbBannerOverWebSocket(
      `${wsBase}/box-vnc/${WORKER_ID}/websockify?network_token=${encodeURIComponent(networkToken)}`,
    );
    assert.match(rfbPrimary, /^RFB 003\.\d{3}$/);

    const rfbForkPrimary = await readRfbBannerOverWebSocket(
      `${wsBase}/websockify?token=${assignedWin}&network_token=${encodeURIComponent(networkToken)}`,
    );
    assert.match(rfbForkPrimary, /^RFB 003\.\d{3}$/);

    const rfbForkPrefixed = await readRfbBannerOverWebSocket(
      `${wsBase}/box-fork-vnc/${WORKER_ID}/websockify?token=${secondaryWin}&network_token=${encodeURIComponent(networkToken)}`,
    );
    assert.match(rfbForkPrefixed, /^RFB 003\.\d{3}$/);
  });

  it("2. launches unmodified Grok Bot 1.17.0 on dedicated Xvfb (:123..:137) with container :1340 disabled, verifies Bot's computer is ready (no Unreachable) and opens live VNC desktop view", async () => {
    assert.ok(service, "service must be booted");
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const baseUrl = service.listenUrl;

    // Confirm `:1340` inside container is STILL completely closed before launching Grok Bot 1.17.0
    const check1340 = execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        "if (exec 3<>/dev/tcp/127.0.0.1/1340) 2>/dev/null; then echo OPEN; else echo CLOSED; fi",
      ],
      { encoding: "utf8" },
    ).trim();
    assert.equal(check1340, "CLOSED");

    // Launch real Linux terminal & file manager on active container displays (`:1`, `:2`, `:3`) so embedded VNC view is unmistakably live
    execFileSync(
      "docker",
      [
        "exec",
        CONTAINER_NAME,
        "bash",
        "-lc",
        [
          "mkdir -p /workspace /home/box/v051-proof && chown -R box:box /workspace /home/box/v051-proof",
          "cat <<'EOF' > /home/box/v051-proof/gateway-inprocess-status.txt",
          "SAND_SUPERVISOR_ENABLED=0",
          "CONTAINER_PORT_1340=CLOSED (no second sand-host!)",
          "CONTROL_PLANE_BOX_GATEWAY=IN_PROCESS_AUTHORITATIVE",
          "ACTIVE_PORTS=1337(exec-daemon),1339(window-router),6080(vnc),6081(fork-vnc)",
          "EOF",
          "chown box:box /home/box/v051-proof/gateway-inprocess-status.txt",
          "cat <<'EOF' > /tmp/v051-terminal-session.sh",
          "#!/usr/bin/env bash",
          "cd /workspace",
          "clear",
          "printf '$ echo DISPLAY=$DISPLAY && uname -srm\\n'",
          "echo \"DISPLAY=$DISPLAY\" && uname -srm",
          "printf '\\n$ ss -ltn | grep -E \":(1337|1339|1340|6080|6081) \"\\n'",
          "ss -ltn | grep -E ':(1337|1339|1340|6080|6081) ' || true",
          "printf '\\n$ cat /home/box/v051-proof/gateway-inprocess-status.txt\\n'",
          "cat /home/box/v051-proof/gateway-inprocess-status.txt",
          "printf '\\nbox@worker-inproc-01:/workspace$ '",
          "exec sleep 3600",
          "EOF",
          "chmod 0755 /tmp/v051-terminal-session.sh && chown box:box /tmp/v051-terminal-session.sh",
          "for d in 1 2 3; do",
          "  if [ -S \"/tmp/.X11-unix/X${d}\" ]; then",
          "    su - box -c \"DISPLAY=:${d} xsetroot -solid '#2e3440' >/dev/null 2>&1 || true\"",
          "    su - box -c \"DISPLAY=:${d} nohup /usr/bin/xfce4-terminal --hide-menubar --geometry=78x22+26+30 --title='box@worker-inproc-01 (no :1340)' -x /tmp/v051-terminal-session.sh >/tmp/v051-term-${d}.log 2>&1 </dev/null &\" || true",
          "  fi",
          "done",
        ].join("\n"),
      ],
      { stdio: "pipe" },
    );
    await sleep(1400);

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
      { pinnedAgents: { agentIds: [primaryAgentId] }, hasSeenOnboarding: true },
      ownerToken,
    );

    const [cdpPort] = await allocateHighLoopbackPorts(1);

    // Strictly enforce assigned Xvfb display range `:123..:137`
    const displayNum = findFreeDisplay(123, 137);
    assert.ok(
      displayNum >= 123 && displayNum <= 137,
      `Isolated Xvfb display :${displayNum} must stay strictly within :123..:137`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-v051-f2-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_OUT_PATH), { recursive: true });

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
          `--remote-debugging-port=${cdpPort}`,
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

      await sleep(1200);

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
          await sleep(260);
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

      await sleep(1600);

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

      await sleep(500);

      // Expand sidebar if collapsed and click `V051 In-Process Computer` row via live DOM coordinates (Roster V2 aware)
      const botRowRect = await cdpEvalPage<{
        expandX: number;
        expandY: number;
        botX: number;
        botY: number;
      }>(
        cdpPort,
        `(() => {
          const expandBtn = document.querySelector('[aria-label="Expand sidebar"], [aria-label="Show sidebar"]');
          let expandX = 0, expandY = 0;
          if (expandBtn) {
            const er = expandBtn.getBoundingClientRect();
            if (er.width > 0 && er.height > 0) {
              expandX = Math.round(er.left + er.width / 2);
              expandY = Math.round(er.top + er.height / 2);
            }
          }
          const candidates = Array.from(document.querySelectorAll('button, a, [role="button"], [role="listitem"], div, span'))
            .filter((el) => {
              const t = (el.textContent ?? "").trim();
              if (!t.includes("V051 In-Process Computer")) return false;
              const r = el.getBoundingClientRect();
              return r.width > 24 && r.width < 420 && r.height >= 12 && r.height < 120 && r.left < 400 && r.top > 20;
            })
            .sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
          const target = candidates[0];
          if (!target) return { expandX, expandY, botX: 0, botY: 0 };
          const r = target.getBoundingClientRect();
          return {
            expandX,
            expandY,
            botX: Math.round(r.left + Math.min(r.width / 2, 80)),
            botY: Math.round(r.top + r.height / 2),
          };
        })()`,
      );

      if (botRowRect && botRowRect.expandX > 0) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(botRowRect.expandX), String(botRowRect.expandY), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
        await sleep(700);
      }

      if (botRowRect && botRowRect.botX > 0 && botRowRect.botY > 0) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(botRowRect.botX), String(botRowRect.botY), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } else {
        execFileSync("/usr/bin/xdotool", ["mousemove", "110", "145", "click", "1"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      }
      await sleep(900);

      // Open right-hand Details (`InfoPane`) via header Details button (if not already open) or `Ctrl+Alt+B`
      const detailsState = await cdpEvalPage<{
        hasInfoPaneComputerBtn: boolean;
        toggleX: number;
        toggleY: number;
        labels: string[];
      }>(
        cdpPort,
        `(() => {
          const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
          const hasInfoPaneComputerBtn = btns.some((b) => {
            const t = (b.textContent ?? "").trim();
            const r = b.getBoundingClientRect();
            return r.left >= 1000 && r.width > 20 && /^Bot['’]s computer\\b/i.test(t);
          });
          const labels = btns
            .map((b) => b.getAttribute("aria-label") || b.getAttribute("title") || (b.textContent ?? "").trim())
            .filter(Boolean)
            .slice(0, 40);
          const toggle = btns.find((b) => {
            const lbl = (b.getAttribute("aria-label") || b.getAttribute("title") || "").toLowerCase();
            const r = b.getBoundingClientRect();
            return (
              r.width > 10 &&
              r.height > 10 &&
              r.left > 800 &&
              r.top < 110 &&
              (lbl.includes("detail") || lbl.includes("info"))
            );
          });
          if (!toggle) return { hasInfoPaneComputerBtn, toggleX: 0, toggleY: 0, labels };
          const r = toggle.getBoundingClientRect();
          return {
            hasInfoPaneComputerBtn,
            toggleX: Math.round(r.left + r.width / 2),
            toggleY: Math.round(r.top + r.height / 2),
            labels,
          };
        })()`,
      );

      if (!detailsState?.hasInfoPaneComputerBtn) {
        if (detailsState && detailsState.toggleX > 0) {
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", String(detailsState.toggleX), String(detailsState.toggleY), "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        } else {
          execFileSync("/usr/bin/xdotool", ["windowfocus", "--sync", winId, "key", "ctrl+alt+b"], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
        }
      }

      // Wait for real Grok Bot 1.17.0 client to query `/box-gateway/<workerId>/api/getForeverBoxStatus` and receive 200 OK!
      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          return reqs.some(
            (r) =>
              r.url.startsWith(`/box-gateway/${WORKER_ID}/api/getForeverBoxStatus`) &&
              r.statusCode === 200,
          );
        },
        12_000,
        120,
        () =>
          `Grok Bot 1.17.0 /box-gateway/<workerId>/api/getForeverBoxStatus 200 OK (labels=${JSON.stringify(detailsState?.labels ?? [])}, trace=${JSON.stringify(
            service!
              .httpServer.getRecordedRequests()
              .slice(recordedOffset)
              .map((r) => `${r.method} ${r.url.split("?")[0]} -> ${r.statusCode}`)
              .slice(-30),
          )})`,
      );
      await sleep(1000);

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

      // Click `Bot's computer` row inside right-hand `InfoPane` via live DOM coordinates (scrolling into view if needed)
      let computerBtnRect:
        | { x: number; y: number; found: boolean; info?: string }
        | undefined;
      for (let attempt = 0; attempt < 10; attempt++) {
        computerBtnRect = await cdpEvalPage<{
          x: number;
          y: number;
          found: boolean;
          info?: string;
        }>(
          cdpPort,
          `(() => {
            const leaves = Array.from(document.querySelectorAll('button, [role="button"], a, div, span'))
              .filter((el) => {
                const t = (el.textContent ?? "").trim();
                const r = el.getBoundingClientRect();
                return r.left >= 1000 && /^Bot['’]s computer\\b/i.test(t) && t.length < 120;
              })
              .map((el) => {
                const btn = el.closest('button, [role="button"], a');
                if (btn) {
                  const br = btn.getBoundingClientRect();
                  const bt = (btn.textContent ?? "").trim();
                  if (br.left >= 1000 && bt.length < 160) return btn;
                }
                return el;
              });
            const candidates = Array.from(new Set(leaves)).sort((a, b) => {
              const ra = a.getBoundingClientRect();
              const rb = b.getBoundingClientRect();
              const aIsBtn = a.matches('button, [role="button"], a') ? 0 : 1;
              const bIsBtn = b.matches('button, [role="button"], a') ? 0 : 1;
              if (aIsBtn !== bIsBtn) return aIsBtn - bIsBtn;
              return ra.width * ra.height - rb.width * rb.height;
            });
            const target = candidates[0];
            if (!target) {
              const rightBtns = Array.from(document.querySelectorAll('button, [role="button"]'))
                .filter((b) => b.getBoundingClientRect().left >= 950)
                .map((b) => (b.textContent ?? "").trim().slice(0, 40) + "@" + Math.round(b.getBoundingClientRect().left) + "," + Math.round(b.getBoundingClientRect().top));
              return {
                x: 0,
                y: 0,
                found: false,
                info: "no-right-pane-match; rightBtns=" + JSON.stringify(rightBtns),
              };
            }
            target.scrollIntoView({ block: "center", inline: "nearest" });
            const r = target.getBoundingClientRect();
            return {
              x: Math.round(r.left + r.width / 2),
              y: Math.round(r.top + r.height / 2),
              found: r.width > 10 && r.width < 500 && r.height > 10 && r.height < 160,
              info: target.tagName + ":" + Math.round(r.left) + "," + Math.round(r.top) + "," + Math.round(r.width) + "x" + Math.round(r.height) + ":" + (target.textContent ?? "").trim().slice(0, 60),
            };
          })()`,
        );
        if (computerBtnRect?.found) {
          break;
        }
        await sleep(350);
      }

      if (computerBtnRect?.found) {
        await sleep(200);
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(computerBtnRect.x), String(computerBtnRect.y), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } else {
        for (const clickY of [474, 484, 462, 496, 448, 510, 436, 524, 560, 600, 640, 680]) {
          if (hasClientVncHttp200()) break;
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", "1250", String(clickY), "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
          await sleep(750);
        }
      }

      await waitFor(
        () => hasClientVncHttp200() && hasClientVncWsUpgrade101(),
        15_000,
        150,
        () =>
          `embedded VNC HTTP 200 + WebSocket 101 UPGRADE (btn=${JSON.stringify(computerBtnRect)}, trace=${JSON.stringify(
            service!
              .httpServer.getRecordedRequests()
              .slice(recordedOffset)
              .map((r) => `${r.method} ${r.url.split("?")[0]} -> ${r.statusCode}`)
              .slice(-25),
          )})`,
      );

      // Park cursor neutrally and allow `<webview class="sand-box-vnc">` to render live X11 RFB frame
      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(3200);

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
          SCREENSHOT_OUT_PATH,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_OUT_PATH), true);
      const shotStat = fs.statSync(SCREENSHOT_OUT_PATH);
      assert.ok(
        shotStat.size > 40 * 1024,
        `Expected real Grok Bot 1.17.0 screenshot > 40KB, got ${shotStat.size}`,
      );

      const clientReqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
      const gatewayPrefix = `/box-gateway/${WORKER_ID}`;
      const gatewayReqs = clientReqs.filter((r) =>
        r.url.startsWith(`${gatewayPrefix}/`),
      );
      const allowlistedGatewayReqs = gatewayReqs.filter((r) => {
        const pathname = r.url.split("?")[0] ?? "";
        const sub = pathname.slice(gatewayPrefix.length);
        return ALLOWED_BOX_GATEWAY_SUBPATHS.has(sub);
      });
      const nonAllowlistedGatewayReqs = gatewayReqs.filter((r) => {
        const pathname = r.url.split("?")[0] ?? "";
        const sub = pathname.slice(gatewayPrefix.length);
        return !ALLOWED_BOX_GATEWAY_SUBPATHS.has(sub);
      });
      assert.ok(
        allowlistedGatewayReqs.length >= 2,
        `Expected real client allowlisted /box-gateway/${WORKER_ID}/* traffic, got ${JSON.stringify(gatewayReqs)}`,
      );
      assert.equal(
        allowlistedGatewayReqs.every((r) => r.statusCode === 200),
        true,
        `Every allowlisted client /box-gateway/${WORKER_ID}/* call must succeed with 200 OK (got ${JSON.stringify(allowlistedGatewayReqs)})`,
      );
      assert.equal(
        nonAllowlistedGatewayReqs.every((r) => r.statusCode === 403),
        true,
        `Every non-allowlisted client /box-gateway/${WORKER_ID}/* call must be rejected with 403 (got ${JSON.stringify(nonAllowlistedGatewayReqs)})`,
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
