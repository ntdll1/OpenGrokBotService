import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";

import { WorkerPoolRegistry } from "../src/ogbs/box/worker-pool-registry.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import type { OpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  ALLOWED_BOX_GATEWAY_SUBPATHS,
  BoxVncGatewayProxy,
  HttpEdgeServer,
  VNC_SESSION_COOKIE_NAME,
} from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import { GrokBotServiceAdapter } from "../src/ogbs/edge/grokbot-service-adapter.ts";
import { PkceAuthController } from "../src/ogbs/edge/pkce-auth-controller.ts";
import { bootOpenSandHost } from "../src/ogbs/host/open-extension-registry.ts";
import type { BootedOpenSandHost } from "../src/ogbs/host/open-extension-registry.ts";
import { ConnectCodec } from "../src/ogbs/proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import { WatchGrokBotTranscriptsHub } from "../src/ogbs/transcript-watch/watch-transcripts-hub.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const EXPECTED_PKG_VERSION = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_VNC_PROXY = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.3.0/m3-t3-grokbot-117-vnc-proxy.png",
);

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
  intervalMs = 80,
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

function mintHs256UserJwt(jwtSecret: string, userId: number, ttlSec = 3600): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString("base64url");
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

interface RecordedUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

interface MockWorkerServers {
  readonly workerId: string;
  readonly gatewayToken: string;
  readonly vncPort: number;
  readonly forkVncPort: number;
  readonly gatewayPort: number;
  readonly vncHttpRequests: RecordedUpstreamRequest[];
  readonly vncWsUpgrades: Array<{ url: string; headers: IncomingHttpHeaders }>;
  readonly forkVncHttpRequests: RecordedUpstreamRequest[];
  readonly forkVncWsUpgrades: Array<{ url: string; headers: IncomingHttpHeaders }>;
  readonly gatewayRequests: RecordedUpstreamRequest[];
  forbiddenRouteReachedCount: number;
  sseClientDisconnectCount: number;
  getActiveSseCount(): number;
  broadcastSse(eventName: string, payload: unknown): void;
  close(): Promise<void>;
}

async function readBodyText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function listenEphemeral(server: http.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function closeServerWithSockets(server: http.Server, sockets: Set<Socket>): Promise<void> {
  for (const s of sockets) {
    try {
      s.destroy();
    } catch {}
  }
  sockets.clear();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startMockWorkerCluster(workerId: string, gatewayToken: string): Promise<MockWorkerServers> {
  const vncHttpRequests: RecordedUpstreamRequest[] = [];
  const vncWsUpgrades: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const forkVncHttpRequests: RecordedUpstreamRequest[] = [];
  const forkVncWsUpgrades: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
  const gatewayRequests: RecordedUpstreamRequest[] = [];

  const vncSockets = new Set<Socket>();
  const forkSockets = new Set<Socket>();
  const gwSockets = new Set<Socket>();
  const activeSseResponses = new Set<ServerResponse>();

  let forbiddenRouteReachedCount = 0;
  let sseClientDisconnectCount = 0;

  // 1. Primary :6080 VNC static + WebSocket RFB server
  const vncServer = http.createServer(async (req, res) => {
    const body = await readBodyText(req);
    vncHttpRequests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body,
    });

    // Enforce zero leaked edge auth/origin headers on upstream :6080
    if (
      req.headers.origin !== undefined ||
      req.headers.cookie !== undefined ||
      req.headers.authorization !== undefined ||
      req.headers["x-anyrun-network-token"] !== undefined ||
      (req.url ?? "").includes("network_token=")
    ) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "leaked_sensitive_header_or_query_on_vnc" }));
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/vnc.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body data-worker="${workerId}" data-port="6080">noVNC Primary</body></html>`);
      return;
    }
    if (pathname === "/core/rfb.js" || pathname === "/app/ui.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(`export const VNC_WORKER = "${workerId}:6080:${pathname}";\n`);
      return;
    }
    if (pathname === "/app/styles/base.css") {
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
      res.end(`/* ${workerId}:6080 css */ body { margin: 0; }\n`);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  vncServer.on("connection", (s) => {
    vncSockets.add(s);
    s.on("close", () => vncSockets.delete(s));
  });

  const vncWss = new WebSocketServer({ noServer: true });
  vncServer.on("upgrade", (req, socket, head) => {
    vncWsUpgrades.push({ url: req.url ?? "/", headers: { ...req.headers } });
    // Mirror 520daed LoopbackOriginGuard: reject if mismatched Origin or leaked edge tokens arrive
    if (
      req.headers.origin !== undefined ||
      req.headers.cookie !== undefined ||
      req.headers.authorization !== undefined ||
      req.headers["x-anyrun-network-token"] !== undefined ||
      (req.url ?? "").includes("network_token=")
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    vncWss.handleUpgrade(req, socket, head, (ws) => {
      // Send initial binary RFB 3.8 server greeting frame immediately on connect
      ws.send(Buffer.from(`RFB 003.008\nPRIMARY:${workerId}`, "utf8"), { binary: true });
      ws.on("message", (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const prefix = Buffer.from(`${workerId}:6080:`, "utf8");
        ws.send(Buffer.concat([prefix, buf]), { binary: isBinary });
      });
    });
  });

  // 2. Fork :6081 VNC static + TokenFile WebSocket RFB server
  const forkVncServer = http.createServer(async (req, res) => {
    const body = await readBodyText(req);
    forkVncHttpRequests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body,
    });

    if (
      req.headers.origin !== undefined ||
      req.headers.cookie !== undefined ||
      req.headers.authorization !== undefined ||
      req.headers["x-anyrun-network-token"] !== undefined ||
      (req.url ?? "").includes("network_token=")
    ) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "leaked_sensitive_header_or_query_on_fork_vnc" }));
      return;
    }

    const pathname = (req.url ?? "/").split("?")[0] ?? "/";
    if (pathname === "/vnc.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body data-worker="${workerId}" data-port="6081">noVNC Fork</body></html>`);
      return;
    }
    if (pathname === "/core/rfb.js" || pathname === "/app/ui.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end(`export const FORK_VNC_WORKER = "${workerId}:6081:${pathname}";\n`);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  forkVncServer.on("connection", (s) => {
    forkSockets.add(s);
    s.on("close", () => forkSockets.delete(s));
  });

  const forkWss = new WebSocketServer({ noServer: true });
  forkVncServer.on("upgrade", (req, socket, head) => {
    forkVncWsUpgrades.push({ url: req.url ?? "/", headers: { ...req.headers } });
    if (
      req.headers.origin !== undefined ||
      req.headers.cookie !== undefined ||
      req.headers.authorization !== undefined ||
      req.headers["x-anyrun-network-token"] !== undefined ||
      (req.url ?? "").includes("network_token=")
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const displayToken = parsed.searchParams.get("token") ?? "none";
    forkWss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(Buffer.from(`RFB 003.008\nFORK:${workerId}:${displayToken}`, "utf8"), { binary: true });
      ws.on("message", (data, isBinary) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const prefix = Buffer.from(`${workerId}:6081:${displayToken}:`, "utf8");
        ws.send(Buffer.concat([prefix, buf]), { binary: isBinary });
      });
    });
  });

  // 3. Forever-Box :1340 Gateway HTTP + SSE server
  let gatewayPort = 0;
  const gatewayServer = http.createServer(async (req, res) => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    if (
      pathname.startsWith("/local-exec") ||
      pathname.startsWith("/webauthn") ||
      !ALLOWED_BOX_GATEWAY_SUBPATHS.has(pathname)
    ) {
      forbiddenRouteReachedCount += 1;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden_route_leaked_to_upstream", pathname }));
      return;
    }

    // Strict verification of header rewriting & sanitization required by §1.4.2
    if (req.headers.origin !== undefined) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "origin_header_was_not_stripped" }));
      return;
    }
    if (
      req.headers.cookie !== undefined ||
      req.headers["x-sand-gateway-credential"] !== undefined ||
      req.headers["x-sand-gateway-token"] !== undefined ||
      req.headers["x-anyrun-network-token"] !== undefined ||
      req.headers["x-anyrun-port-token"] !== undefined ||
      rawUrl.includes("network_token=")
    ) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "client_credential_header_or_query_leaked" }));
      return;
    }
    if (req.headers.host !== `127.0.0.1:${gatewayPort}`) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "host_header_not_rewritten", actualHost: req.headers.host }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${gatewayToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: "invalid_gateway_bearer",
          actualAuthorization: req.headers.authorization,
        }),
      );
      return;
    }

    if (pathname === "/events") {
      gatewayRequests.push({
        method: req.method ?? "GET",
        url: rawUrl,
        headers: { ...req.headers },
        body: "",
      });
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      activeSseResponses.add(res);
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({ type: "snapshot", workerId, status: "running" })}\n\n`,
      );
      res.on("close", () => {
        if (activeSseResponses.delete(res)) {
          sseClientDisconnectCount += 1;
        }
      });
      return;
    }

    const body = await readBodyText(req);
    gatewayRequests.push({
      method: req.method ?? "GET",
      url: rawUrl,
      headers: { ...req.headers },
      body,
    });

    if (pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, workerId, pid: process.pid, isBusy: false, activeAgentId: null }));
      return;
    }

    if (pathname === "/events/echo") {
      const nonce = parsedUrl.searchParams.get("nonce") ?? "default-nonce";
      for (const sseRes of activeSseResponses) {
        sseRes.write(`:echo ${nonce}\n\n`);
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true, workerId, nonce, streams: activeSseResponses.size }));
      return;
    }

    const parsedBody = body.trim().length > 0 ? JSON.parse(body) : {};
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        workerId,
        route: pathname,
        received: parsedBody,
      }),
    );
  });
  gatewayServer.on("connection", (s) => {
    gwSockets.add(s);
    s.on("close", () => gwSockets.delete(s));
  });

  const vncPort = await listenEphemeral(vncServer);
  const forkVncPort = await listenEphemeral(forkVncServer);
  gatewayPort = await listenEphemeral(gatewayServer);

  return {
    workerId,
    gatewayToken,
    vncPort,
    forkVncPort,
    gatewayPort,
    vncHttpRequests,
    vncWsUpgrades,
    forkVncHttpRequests,
    forkVncWsUpgrades,
    gatewayRequests,
    get forbiddenRouteReachedCount() {
      return forbiddenRouteReachedCount;
    },
    set forbiddenRouteReachedCount(val: number) {
      forbiddenRouteReachedCount = val;
    },
    get sseClientDisconnectCount() {
      return sseClientDisconnectCount;
    },
    set sseClientDisconnectCount(val: number) {
      sseClientDisconnectCount = val;
    },
    getActiveSseCount() {
      return activeSseResponses.size;
    },
    broadcastSse(eventName: string, payload: unknown) {
      for (const sseRes of activeSseResponses) {
        sseRes.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      }
    },
    async close() {
      for (const sseRes of activeSseResponses) {
        try {
          sseRes.end();
        } catch {}
      }
      activeSseResponses.clear();
      vncWss.close();
      forkWss.close();
      await Promise.all([
        closeServerWithSockets(vncServer, vncSockets),
        closeServerWithSockets(forkVncServer, forkSockets),
        closeServerWithSockets(gatewayServer, gwSockets),
      ]);
    },
  };
}

function connectWsExpectOpen(
  url: string,
  headers?: Record<string, string>,
): Promise<{ ws: WebSocket; firstFrame: Buffer }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WS open + greeting on ${url}`));
    }, 8_000);

    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error(`Unexpected HTTP ${res.statusCode} during WS upgrade to ${url}`));
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("message", (data) => {
      clearTimeout(timer);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      resolve({ ws, firstFrame: buf });
    });
  });
}

function sendBinaryAndAwaitReply(ws: WebSocket, payload: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for WS binary echo"));
    }, 5_000);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("message", (data) => {
      clearTimeout(timer);
      resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
    ws.send(payload, { binary: true });
  });
}

function connectWsExpectHttpRejection(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`Timed out waiting for WS rejection on ${url}`));
    }, 8_000);

    ws.once("open", () => {
      clearTimeout(timer);
      ws.close();
      reject(new Error(`Expected WS upgrade rejection on ${url}, but connection opened`));
    });
    ws.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      const code = res.statusCode ?? 0;
      res.resume();
      ws.terminate();
      resolve(code);
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function extractCookieValueAndAttrs(
  setCookieHeader: string | null,
  cookieName: string,
): { value: string; attrsLower: string } {
  assert.ok(setCookieHeader, `Expected Set-Cookie header containing ${cookieName}`);
  const parts = setCookieHeader.split(";");
  const first = parts[0]!.trim();
  const eq = first.indexOf("=");
  assert.ok(eq > 0, `Malformed Set-Cookie header: ${setCookieHeader}`);
  assert.equal(first.slice(0, eq), cookieName);
  return {
    value: decodeURIComponent(first.slice(eq + 1)),
    attrsLower: parts.slice(1).join(";").toLowerCase(),
  };
}

describe("M3-T3: BoxVncGatewayProxy Same-Origin VNC, Fork-VNC, Websockify & :1340 Gateway RBAC Proxy", () => {
  let tmpRoot: string;
  let workerA: MockWorkerServers;
  let workerB: MockWorkerServers;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m3-t3-proxy-"));
    workerA = await startMockWorkerCluster("worker-a", "gw-secret-token-alpha");
    workerB = await startMockWorkerCluster("worker-b", "gw-secret-token-bravo");
  });

  after(async () => {
    await workerA?.close();
    await workerB?.close();
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. preserves 100% M1/M2 backward compatibility (404 when sandbox disabled, /healthz 0.3.0, /blobs/* presigned URLs)", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "compat-disabled"),
      JWT_SECRET: "m3-t3-compat-jwt-secret",
    });
    assert.equal(cfg.sandboxEnabled, false);

    const auth = new PkceAuthController(cfg);
    const boxProxy = new BoxVncGatewayProxy(cfg);
    const edge = new HttpEdgeServer({
      config: cfg,
      auth,
      boxProxy,
      dispatcher: {},
    });

    await edge.listen();
    cfg.listenPort = edge.port;
    cfg.publicBaseUrl = edge.listenUrl;

    try {
      const healthRes = await fetch(`${edge.listenUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), {
        ok: true,
        service: "open-grokbot-service",
        version: EXPECTED_PKG_VERSION,
        sandboxEnabled: false,
      });

      // Verify /blobs/* presigned PUT + GET remain 100% intact
      const putUrl = edge.signBlobPresignedUrl("compat-test.bin", "PUT");
      const getUrl = edge.signBlobPresignedUrl("compat-test.bin", "GET");
      const putRes = await fetch(putUrl, { method: "PUT", body: Buffer.from("m3-t3-blob-ok") });
      assert.equal(putRes.status, 200);
      const getRes = await fetch(getUrl);
      assert.equal(getRes.status, 200);
      assert.equal(await getRes.text(), "m3-t3-blob-ok");

      // Verify /box-vnc/*, /box-fork-vnc/*, /box-gateway/*, and WS /websockify return 404 when disabled
      for (const p of ["/box-vnc/worker-a/vnc.html", "/box-fork-vnc/worker-a/vnc.html", "/box-gateway/worker-a/health"]) {
        const r = await fetch(`${edge.listenUrl}${p}`);
        assert.equal(r.status, 404);
      }

      const wsCode = await connectWsExpectHttpRejection(
        `${edge.listenUrl.replace("http://", "ws://")}/websockify`,
      );
      assert.equal(wsCode, 404);
    } finally {
      await edge.close();
      auth.close();
    }
  });

  it("2. enforces Path-Scoped Cookie RBAC, Kit() host-cache immunity, cross-tenant 403 isolation, and instant lease revocation on /box-vnc/* & /box-fork-vnc/*", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "vnc-rbac"),
      JWT_SECRET: "m3-t3-vnc-rbac-jwt-secret",
    });

    const auth = new PkceAuthController(cfg);
    const workerPool = new WorkerPoolRegistry(cfg, {
      inMemory: true,
      workers: [
        {
          workerId: workerA.workerId,
          host: "127.0.0.1",
          execPort: 31337,
          windowRouterPort: 31339,
          gatewayPort: workerA.gatewayPort,
          vncPort: workerA.vncPort,
          forkVncPort: workerA.forkVncPort,
          gatewayToken: workerA.gatewayToken,
        },
        {
          workerId: workerB.workerId,
          host: "127.0.0.1",
          execPort: 32337,
          windowRouterPort: 32339,
          gatewayPort: workerB.gatewayPort,
          vncPort: workerB.vncPort,
          forkVncPort: workerB.forkVncPort,
          gatewayToken: workerB.gatewayToken,
        },
      ],
    });

    const boxProxy = new BoxVncGatewayProxy(cfg, { workerPool, auth });
    const edge = new HttpEdgeServer({
      config: cfg,
      auth,
      boxProxy,
      dispatcher: {},
    });
    await edge.listen();
    cfg.listenPort = edge.port;
    cfg.publicBaseUrl = edge.listenUrl;

    try {
      const endpointsA = workerPool.buildEnsureSandBoxEndpoints({
        userId: 1,
        publicBaseUrl: edge.listenUrl,
      });
      assert.equal(endpointsA.worker.workerId, "worker-a");

      const endpointsB = workerPool.buildEnsureSandBoxEndpoints({
        userId: 2,
        publicBaseUrl: edge.listenUrl,
      });
      assert.equal(endpointsB.worker.workerId, "worker-b");

      const jwtUserA = mintHs256UserJwt(cfg.jwtSecret, 1);
      const jwtUserB = mintHs256UserJwt(cfg.jwtSecret, 2);

      // 2a. Anonymous requests without Cookie or token -> 401
      const anonHtml = await fetch(`${edge.listenUrl}/box-vnc/worker-a/vnc.html`);
      assert.equal(anonHtml.status, 401);
      const anonRfb = await fetch(`${edge.listenUrl}/box-vnc/worker-a/core/rfb.js`);
      assert.equal(anonRfb.status, 401);

      // 2b. Initial iframe GET /box-vnc/worker-a/vnc.html?path=...&network_token=<tokA> -> 200 + Path-Scoped Cookie
      const htmlRes = await fetch(endpointsA.vncUrl, {
        headers: { Origin: edge.listenUrl },
      });
      assert.equal(htmlRes.status, 200);
      const htmlBody = await htmlRes.text();
      assert.match(htmlBody, /data-worker="worker-a"/);
      assert.match(htmlBody, /data-port="6080"/);

      const parsedCookieA = extractCookieValueAndAttrs(
        htmlRes.headers.get("set-cookie"),
        VNC_SESSION_COOKIE_NAME,
      );
      assert.equal(parsedCookieA.value, endpointsA.networkToken);
      assert.ok(parsedCookieA.attrsLower.includes("httponly"), "Cookie must be HttpOnly");
      assert.ok(parsedCookieA.attrsLower.includes("samesite=lax"), "Cookie must be SameSite=Lax");
      assert.ok(
        parsedCookieA.attrsLower.includes("path=/box-vnc/worker-a/"),
        `Cookie must be scoped to Path=/box-vnc/worker-a/, got: ${parsedCookieA.attrsLower}`,
      );

      // 2c. Kit() subresource GET /box-vnc/worker-a/core/rfb.js WITHOUT query token or Authorization (Cookie only) -> 200
      const rfbRes = await fetch(`${edge.listenUrl}/box-vnc/worker-a/core/rfb.js`, {
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(parsedCookieA.value)}`,
        },
      });
      assert.equal(rfbRes.status, 200);
      assert.match(await rfbRes.text(), /worker-a:6080:\/core\/rfb\.js/);
      assert.equal(
        rfbRes.headers.get("set-cookie"),
        null,
        "Cookie-authenticated subresource requests need not re-emit Set-Cookie",
      );

      // 2d. Fork-VNC /box-fork-vnc/worker-a/vnc.html?network_token=<tokA> -> Path=/box-fork-vnc/worker-a/ -> :6081 subresources
      const forkHtmlRes = await fetch(
        `${endpointsA.forkVncBaseUrl}/vnc.html?network_token=${encodeURIComponent(endpointsA.networkToken)}`,
      );
      assert.equal(forkHtmlRes.status, 200);
      assert.match(await forkHtmlRes.text(), /data-port="6081"/);
      const parsedForkCookieA = extractCookieValueAndAttrs(
        forkHtmlRes.headers.get("set-cookie"),
        VNC_SESSION_COOKIE_NAME,
      );
      assert.ok(parsedForkCookieA.attrsLower.includes("path=/box-fork-vnc/worker-a/"));

      const forkUiRes = await fetch(`${edge.listenUrl}/box-fork-vnc/worker-a/app/ui.js`, {
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(parsedForkCookieA.value)}`,
        },
      });
      assert.equal(forkUiRes.status, 200);
      assert.match(await forkUiRes.text(), /worker-a:6081:\/app\/ui\.js/);

      // 2e. Cross-tenant isolation: User A's query token, Cookie, Header token, or Bearer JWT accessing Worker B -> 403
      const crossQuery = await fetch(
        `${edge.listenUrl}/box-vnc/worker-b/vnc.html?network_token=${encodeURIComponent(endpointsA.networkToken)}`,
      );
      assert.equal(crossQuery.status, 403);

      const crossCookie = await fetch(`${edge.listenUrl}/box-vnc/worker-b/core/rfb.js`, {
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(parsedCookieA.value)}`,
        },
      });
      assert.equal(crossCookie.status, 403);

      const crossHeader = await fetch(`${edge.listenUrl}/box-vnc/worker-b/core/rfb.js`, {
        headers: {
          "x-anyrun-network-token": endpointsA.networkToken,
        },
      });
      assert.equal(crossHeader.status, 403);

      const crossJwt = await fetch(`${edge.listenUrl}/box-vnc/worker-b/core/rfb.js`, {
        headers: {
          Authorization: `Bearer ${jwtUserA}`,
        },
      });
      assert.equal(crossJwt.status, 403);

      // Non-existent worker enumeration attempt by User A -> 403 (no enumeration leak)
      const enumProbe = await fetch(`${edge.listenUrl}/box-vnc/worker-unknown/vnc.html`, {
        headers: { Authorization: `Bearer ${jwtUserA}` },
      });
      assert.equal(enumProbe.status, 403);

      // User B can access their own Worker B via Bearer JWT (which also mints Path=/box-vnc/worker-b/ Cookie)
      const userBOwn = await fetch(`${edge.listenUrl}/box-vnc/worker-b/vnc.html`, {
        headers: { Authorization: `Bearer ${jwtUserB}` },
      });
      assert.equal(userBOwn.status, 200);
      assert.match(await userBOwn.text(), /data-worker="worker-b"/);
      const cookieFromJwtB = extractCookieValueAndAttrs(
        userBOwn.headers.get("set-cookie"),
        VNC_SESSION_COOKIE_NAME,
      );
      assert.ok(cookieFromJwtB.attrsLower.includes("path=/box-vnc/worker-b/"));

      // 2f. Method restriction & path traversal blocking
      const postMethodRes = await fetch(`${edge.listenUrl}/box-vnc/worker-a/vnc.html`, {
        method: "POST",
        headers: { Authorization: `Bearer ${jwtUserA}` },
        body: "nope",
      });
      assert.equal(postMethodRes.status, 405);

      const traversalRes = await fetch(`${edge.listenUrl}/box-vnc/worker-a/..%2f..%2fetc/passwd`, {
        headers: { Authorization: `Bearer ${jwtUserA}` },
      });
      assert.equal(traversalRes.status, 403);

      // 2g. Kit() host-cache immunity across worker migration:
      // User A initially cached `endpointsA.networkToken` (for `worker-a`) in Electron's host-level `Kit()` header map.
      // When `worker-a` goes offline and User A migrates to `worker-a2`, `Kit()` still sends `x-anyrun-network-token: <tokA>`
      // on subresource requests to `/box-vnc/worker-a2/app/ui.js` -> succeeds (200), while `/box-vnc/worker-b/app/ui.js` -> 403!
      workerPool.registerWorker({
        workerId: "worker-a2",
        host: "127.0.0.1",
        gatewayPort: workerA.gatewayPort,
        vncPort: workerA.vncPort,
        forkVncPort: workerA.forkVncPort,
        gatewayToken: workerA.gatewayToken,
      });
      workerPool.setWorkerEnabled("worker-a", false);
      const assignedA2 = workerPool.assignWorkerForUser(1, "agent-migrated");
      assert.equal(assignedA2?.workerId, "worker-a2");

      const kitCacheSameOwnerRes = await fetch(`${edge.listenUrl}/box-vnc/worker-a2/app/ui.js`, {
        headers: { "x-anyrun-network-token": endpointsA.networkToken },
      });
      assert.equal(kitCacheSameOwnerRes.status, 200);
      const cookieA2 = extractCookieValueAndAttrs(
        kitCacheSameOwnerRes.headers.get("set-cookie"),
        VNC_SESSION_COOKIE_NAME,
      );
      assert.ok(cookieA2.attrsLower.includes("path=/box-vnc/worker-a2/"));

      const kitCacheOtherTenantRes = await fetch(`${edge.listenUrl}/box-vnc/worker-b/app/ui.js`, {
        headers: { "x-anyrun-network-token": endpointsA.networkToken },
      });
      assert.equal(kitCacheOtherTenantRes.status, 403);

      // 2h. Instant lease revocation invalidates already-issued Path-Scoped Cookies immediately
      workerPool.revokeUserLease(1);
      const afterRevokeA2Res = await fetch(`${edge.listenUrl}/box-vnc/worker-a2/core/rfb.js`, {
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(cookieA2.value)}`,
        },
      });
      assert.equal(afterRevokeA2Res.status, 403);

      const afterRevokeRes = await fetch(`${edge.listenUrl}/box-vnc/worker-a/core/rfb.js`, {
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(parsedCookieA.value)}`,
        },
      });
      assert.equal(afterRevokeRes.status, 403);
    } finally {
      await edge.close();
      workerPool.close();
      auth.close();
    }
  });

  it("3. tunnels full-duplex binary RFB frames over WS /websockify (primary :6080 & fork display>=2 :6081) and rejects invalid/cross-tenant handshakes", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "ws-tunnel"),
      JWT_SECRET: "m3-t3-ws-tunnel-jwt-secret",
    });

    const auth = new PkceAuthController(cfg);
    const workerPool = new WorkerPoolRegistry(cfg, {
      inMemory: true,
      workers: [
        {
          workerId: workerA.workerId,
          host: "127.0.0.1",
          gatewayPort: workerA.gatewayPort,
          vncPort: workerA.vncPort,
          forkVncPort: workerA.forkVncPort,
          gatewayToken: workerA.gatewayToken,
        },
        {
          workerId: workerB.workerId,
          host: "127.0.0.1",
          gatewayPort: workerB.gatewayPort,
          vncPort: workerB.vncPort,
          forkVncPort: workerB.forkVncPort,
          gatewayToken: workerB.gatewayToken,
        },
      ],
    });

    const boxProxy = new BoxVncGatewayProxy(cfg, { workerPool, auth });
    const edge = new HttpEdgeServer({
      config: cfg,
      auth,
      boxProxy,
      dispatcher: {},
    });
    await edge.listen();
    cfg.listenPort = edge.port;
    cfg.publicBaseUrl = edge.listenUrl;
    const wsBase = edge.listenUrl.replace("http://", "ws://");

    try {
      const endpointsA = workerPool.buildEnsureSandBoxEndpoints({
        userId: 1,
        publicBaseUrl: edge.listenUrl,
      });
      const endpointsB = workerPool.buildEnsureSandBoxEndpoints({
        userId: 2,
        publicBaseUrl: edge.listenUrl,
      });
      assert.equal(endpointsB.worker.workerId, "worker-b");

      const prevPrimaryUpgrades = workerA.vncWsUpgrades.length;
      const prevForkUpgrades = workerA.forkVncWsUpgrades.length;

      // 3a. Root `WS /websockify?network_token=<tokA>` -> routes to primary :6080 (`/websockify`)
      const primaryConn = await connectWsExpectOpen(
        `${wsBase}/websockify?network_token=${encodeURIComponent(endpointsA.networkToken)}`,
        { Origin: edge.listenUrl },
      );
      try {
        assert.equal(primaryConn.firstFrame.toString("utf8"), "RFB 003.008\nPRIMARY:worker-a");

        const frame1 = crypto.randomBytes(4096);
        const reply1 = await sendBinaryAndAwaitReply(primaryConn.ws, frame1);
        const expectedPrefix1 = Buffer.from("worker-a:6080:", "utf8");
        assert.deepEqual(reply1, Buffer.concat([expectedPrefix1, frame1]));

        const frame2 = crypto.randomBytes(16384);
        const reply2 = await sendBinaryAndAwaitReply(primaryConn.ws, frame2);
        assert.deepEqual(reply2, Buffer.concat([expectedPrefix1, frame2]));
      } finally {
        primaryConn.ws.close();
      }
      assert.equal(workerA.vncWsUpgrades.length, prevPrimaryUpgrades + 1);
      assert.equal(workerA.vncWsUpgrades.at(-1)!.url, "/websockify");

      // 3b. Path-prefixed `WS /box-vnc/worker-a/websockify` using ONLY Path-Scoped Cookie (browser rfb.js flow)
      const cookieConn = await connectWsExpectOpen(`${wsBase}/box-vnc/worker-a/websockify`, {
        Origin: "app://-/index.html",
        Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(endpointsA.networkToken)}`,
      });
      try {
        assert.equal(cookieConn.firstFrame.toString("utf8"), "RFB 003.008\nPRIMARY:worker-a");
        const rfbClientInit = Buffer.from([0x01, 0x00, 0xff, 0x88]);
        const echo = await sendBinaryAndAwaitReply(cookieConn.ws, rfbClientInit);
        assert.deepEqual(echo, Buffer.concat([Buffer.from("worker-a:6080:"), rfbClientInit]));
      } finally {
        cookieConn.ws.close();
      }

      // 3c. Root `WS /websockify?display=2&network_token=<tokA>` -> routes to fork :6081 (`/websockify?token=2`)
      const forkDisplayConn = await connectWsExpectOpen(
        `${wsBase}/websockify?display=2&network_token=${encodeURIComponent(endpointsA.networkToken)}`,
        { Origin: edge.listenUrl },
      );
      try {
        assert.equal(forkDisplayConn.firstFrame.toString("utf8"), "RFB 003.008\nFORK:worker-a:2");
        const payload = crypto.randomBytes(8192);
        const reply = await sendBinaryAndAwaitReply(forkDisplayConn.ws, payload);
        assert.deepEqual(reply, Buffer.concat([Buffer.from("worker-a:6081:2:"), payload]));
      } finally {
        forkDisplayConn.ws.close();
      }
      assert.equal(workerA.forkVncWsUpgrades.length, prevForkUpgrades + 1);
      assert.equal(workerA.forkVncWsUpgrades.at(-1)!.url, "/websockify?token=2");

      // 3d. Exact 1.17.0 `mg()` root `WS /websockify?token=3&network_token=<tokA>&resume_lower_s=900&resume_upper_s=18000`
      const forkTokenConn = await connectWsExpectOpen(
        `${wsBase}/websockify?token=3&network_token=${encodeURIComponent(endpointsA.networkToken)}&resume_lower_s=900&resume_upper_s=18000`,
      );
      try {
        assert.equal(forkTokenConn.firstFrame.toString("utf8"), "RFB 003.008\nFORK:worker-a:3");
        const payload = Buffer.from("fork-window-3-pointer-event");
        const reply = await sendBinaryAndAwaitReply(forkTokenConn.ws, payload);
        assert.deepEqual(reply, Buffer.concat([Buffer.from("worker-a:6081:3:"), payload]));
      } finally {
        forkTokenConn.ws.close();
      }
      assert.equal(workerA.forkVncWsUpgrades.at(-1)!.url, "/websockify?token=3");

      // 3e. Unauthenticated, tampered, cross-tenant, and revoked-lease WebSocket upgrades rejected with 401/403
      const unauthCode = await connectWsExpectHttpRejection(`${wsBase}/websockify`);
      assert.equal(unauthCode, 401);

      const tamperedCode = await connectWsExpectHttpRejection(
        `${wsBase}/websockify?network_token=eyJ1c2VySWQiOjF9.forgedmac`,
      );
      assert.equal(tamperedCode, 401);

      const crossPathCode = await connectWsExpectHttpRejection(
        `${wsBase}/box-vnc/worker-b/websockify?network_token=${encodeURIComponent(endpointsA.networkToken)}`,
      );
      assert.equal(crossPathCode, 403);

      const crossRootCode = await connectWsExpectHttpRejection(
        `${wsBase}/websockify?workerId=worker-b&network_token=${encodeURIComponent(endpointsA.networkToken)}`,
      );
      assert.equal(crossRootCode, 403);

      workerPool.revokeUserLease(1, "worker-a");
      const revokedCode = await connectWsExpectHttpRejection(
        `${wsBase}/websockify?network_token=${encodeURIComponent(endpointsA.networkToken)}`,
      );
      assert.equal(revokedCode, 403);
    } finally {
      await edge.close();
      workerPool.close();
      auth.close();
    }
  });

  it("4. enforces strict 9-route :1340 allowlist, header sanitization, real-time SSE /events streaming + client abort propagation, and blocks /local-exec & /webauthn with 403", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "gw-rbac"),
      JWT_SECRET: "m3-t3-gateway-rbac-jwt-secret",
    });

    const auth = new PkceAuthController(cfg);
    const workerPool = new WorkerPoolRegistry(cfg, {
      inMemory: true,
      workers: [
        {
          workerId: workerA.workerId,
          host: "127.0.0.1",
          gatewayPort: workerA.gatewayPort,
          vncPort: workerA.vncPort,
          forkVncPort: workerA.forkVncPort,
          gatewayToken: workerA.gatewayToken,
        },
        {
          workerId: workerB.workerId,
          host: "127.0.0.1",
          gatewayPort: workerB.gatewayPort,
          vncPort: workerB.vncPort,
          forkVncPort: workerB.forkVncPort,
          gatewayToken: workerB.gatewayToken,
        },
      ],
    });

    const boxProxy = new BoxVncGatewayProxy(cfg, { workerPool, auth });
    const edge = new HttpEdgeServer({
      config: cfg,
      auth,
      boxProxy,
      dispatcher: {},
    });
    await edge.listen();
    cfg.listenPort = edge.port;
    cfg.publicBaseUrl = edge.listenUrl;

    try {
      const endpointsA = workerPool.buildEnsureSandBoxEndpoints({
        userId: 1,
        publicBaseUrl: edge.listenUrl,
      });
      workerPool.buildEnsureSandBoxEndpoints({
        userId: 2,
        publicBaseUrl: edge.listenUrl,
      });
      const jwtUserA = mintHs256UserJwt(cfg.jwtSecret, 1);

      workerA.forbiddenRouteReachedCount = 0;
      workerA.sseClientDisconnectCount = 0;
      const initialGwReqCount = workerA.gatewayRequests.length;

      // 4a. Unauthenticated, Cookie-only (CSRF attempt), and Cross-tenant requests -> 401 / 403
      const unauthGw = await fetch(`${edge.listenUrl}/box-gateway/worker-a/health`);
      assert.equal(unauthGw.status, 401);

      const cookieOnlyGw = await fetch(`${edge.listenUrl}/box-gateway/worker-a/api/setScreenSeat`, {
        method: "POST",
        headers: {
          Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(endpointsA.networkToken)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ seat: "hijack" }),
      });
      assert.equal(cookieOnlyGw.status, 401, "Cookie-only auth must never be accepted on /box-gateway/*");

      const crossTenantGw = await fetch(`${edge.listenUrl}/box-gateway/worker-b/health`, {
        headers: { Authorization: `Bearer ${jwtUserA}` },
      });
      assert.equal(crossTenantGw.status, 403);

      // 4b. Verify all allowlisted non-SSE routes + strict header sanitization (Origin/credentials stripped, gatewayToken injected)
      const poisonedClientHeaders = {
        Authorization: `Bearer ${jwtUserA}`,
        Origin: "https://untrusted-renderer.example",
        Cookie: `${VNC_SESSION_COOKIE_NAME}=${endpointsA.networkToken}; extra=1`,
        "x-sand-gateway-credential": "client-forged-cred",
        "x-sand-gateway-token": "client-forged-gw-tok",
        "x-anyrun-network-token": endpointsA.networkToken,
        "Content-Type": "application/json",
      };

      const healthRes = await fetch(`${edge.listenUrl}/box-gateway/worker-a/health`, {
        headers: poisonedClientHeaders,
      });
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { workerId: string };
      assert.equal(healthJson.workerId, "worker-a");

      const postAllowlistRoutes = [
        "/api/getForeverBoxStatus",
        "/api/ensureForeverBox",
        "/api/handBackForeverBox",
        "/api/setScreenSeat",
        "/api/getHostSettings",
        "/api/setHostSettings",
      ];
      for (const subpath of postAllowlistRoutes) {
        const res = await fetch(`${edge.listenUrl}/box-gateway/worker-a${subpath}`, {
          method: "POST",
          headers: poisonedClientHeaders,
          body: JSON.stringify({ probe: subpath }),
        });
        assert.equal(res.status, 200, `Expected 200 on allowlisted ${subpath}`);
        const json = (await res.json()) as {
          ok: boolean;
          route: string;
          received: Record<string, unknown>;
        };
        assert.equal(json.ok, true);
        assert.equal(json.route, subpath);
        assert.deepEqual(json.received, { probe: subpath });
      }

      // Inspect recorded upstream requests on Worker A :1340 to confirm header rewriting
      const recordedOnA = workerA.gatewayRequests.slice(initialGwReqCount);
      assert.ok(recordedOnA.length >= 7);
      for (const rec of recordedOnA) {
        assert.equal(rec.headers.host, `127.0.0.1:${workerA.gatewayPort}`);
        assert.equal(rec.headers.authorization, `Bearer ${workerA.gatewayToken}`);
        assert.equal(rec.headers.origin, undefined);
        assert.equal(rec.headers.cookie, undefined);
        assert.equal(rec.headers["x-sand-gateway-credential"], undefined);
        assert.equal(rec.headers["x-sand-gateway-token"], undefined);
        assert.equal(rec.headers["x-anyrun-network-token"], undefined);
      }

      // 4c. Verify real-time SSE `/events` streaming + `/events/echo` + immediate upstream abort on client disconnect
      const sseAbort = new AbortController();
      const sseRes = await fetch(
        `${edge.listenUrl}/box-gateway/worker-a/events?channels=forever-box`,
        {
          headers: {
            "x-anyrun-network-token": endpointsA.networkToken,
            Origin: edge.listenUrl,
          },
          signal: sseAbort.signal,
        },
      );
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/i);

      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      let receivedSseText = "";
      const sseLoop = (async () => {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            receivedSseText += decoder.decode(value, { stream: true });
          }
        } catch {
          // Expected on AbortController.abort()
        }
      })();

      await waitFor(
        () => receivedSseText.includes('"type":"snapshot"'),
        5_000,
        30,
        "initial SSE snapshot frame flushed immediately",
      );
      assert.equal(workerA.getActiveSseCount(), 1);

      // Trigger /events/echo and live window broadcast while SSE stream stays open
      const echoRes = await fetch(
        `${edge.listenUrl}/box-gateway/worker-a/events/echo?nonce=echo-live-99`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${jwtUserA}` },
        },
      );
      assert.equal(echoRes.status, 200);
      assert.deepEqual(await echoRes.json(), {
        ok: true,
        workerId: "worker-a",
        nonce: "echo-live-99",
        streams: 1,
      });

      workerA.broadcastSse("forever-box", { windowIndex: 2, title: "Sand Browser" });

      await waitFor(
        () =>
          receivedSseText.includes(":echo echo-live-99") &&
          receivedSseText.includes('"windowIndex":2'),
        5_000,
        30,
        "live SSE echo and forever-box broadcast",
      );

      // Disconnect client -> upstream :1340 SSE request must abort immediately
      sseAbort.abort();
      await sseLoop;
      await waitFor(
        () => workerA.getActiveSseCount() === 0 && workerA.sseClientDisconnectCount >= 1,
        5_000,
        30,
        "upstream :1340 SSE request aborted on client disconnect",
      );

      // 4d. Explicitly block /local-exec*, /webauthn*, non-allowlisted /api/*, and path traversal `..` with 403
      const forbiddenGatewayPaths = [
        "/local-exec",
        "/local-exec/connect",
        "/webauthn",
        "/webauthn/authenticate",
        "/api/runAgentTurn",
        "/api/sendPrompt",
        "/api/createAgent",
        "/api/listAgents",
        "/avatars/default.png",
        "/attachments/secret.txt",
        "/..%2flocal-exec",
        "/api/..%2flocal-exec",
        "/health/extra",
      ];
      for (const badPath of forbiddenGatewayPaths) {
        const res = await fetch(`${edge.listenUrl}/box-gateway/worker-a${badPath}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${jwtUserA}` },
        });
        assert.equal(res.status, 403, `Expected 403 Forbidden for ${badPath}, got ${res.status}`);
      }
      assert.equal(
        workerA.forbiddenRouteReachedCount,
        0,
        "Blocked routes must be rejected at BoxVncGatewayProxy and never reach :1340",
      );
    } finally {
      await edge.close();
      workerPool.close();
      auth.close();
    }
  });

  it("4b. enforces P2-SEC-1 /blobs/<key> multi-tenant Bearer JWT isolation, owner-bound HMAC presigned PUT persistence, and 403 rejection on /blobs/.blob-owners.json", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "blobs-tenant-rbac"),
      JWT_SECRET: "m3-t3-blobs-tenant-rbac-secret",
    });

    const auth = new PkceAuthController(cfg);
    const boxProxy = new BoxVncGatewayProxy(cfg, { auth });
    const edge = new HttpEdgeServer({
      config: cfg,
      auth,
      boxProxy,
      dispatcher: {},
    });

    await edge.listen();
    cfg.listenPort = edge.port;
    cfg.publicBaseUrl = edge.listenUrl;

    try {
      const jwtTenantA = mintHs256UserJwt(cfg.jwtSecret, 1);
      const jwtTenantB = mintHs256UserJwt(cfg.jwtSecret, 2);

      // 1. Tenant A uploads via user-bound presigned PUT URL -> owner recorded in `.blob-owners.json`
      const putUrlA = edge.signBlobPresignedUrl("upl-tenant-a-doc.pdf", "PUT", 900_000, 1);
      const putRes = await fetch(putUrlA, { method: "PUT", body: "tenant-a-pdf-bytes" });
      assert.equal(putRes.status, 200);

      // Tenant A Bearer GET succeeds (200); Tenant B Bearer GET/HEAD/PUT fails with 403 Forbidden!
      const getByOwner = await fetch(`${edge.listenUrl}/blobs/upl-tenant-a-doc.pdf`, {
        headers: { Authorization: `Bearer ${jwtTenantA}` },
      });
      assert.equal(getByOwner.status, 200);
      assert.equal(await getByOwner.text(), "tenant-a-pdf-bytes");

      const getByOther = await fetch(`${edge.listenUrl}/blobs/upl-tenant-a-doc.pdf`, {
        headers: { Authorization: `Bearer ${jwtTenantB}` },
      });
      assert.equal(getByOther.status, 403);

      const putByOther = await fetch(`${edge.listenUrl}/blobs/upl-tenant-a-doc.pdf`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${jwtTenantB}` },
        body: "tamper",
      });
      assert.equal(putByOther.status, 403);

      // 2. Unowned `att-*` system artifact on disk cannot be read via Bearer JWT by an unassociated tenant
      fs.writeFileSync(
        path.join(cfg.dataDir, "blobs", "att-0123456789abcdef-system.pdf"),
        "system-artifact",
      );
      const unownedAttGet = await fetch(
        `${edge.listenUrl}/blobs/att-0123456789abcdef-system.pdf`,
        { headers: { Authorization: `Bearer ${jwtTenantB}` } },
      );
      assert.equal(unownedAttGet.status, 403);

      // Presigned GET URL for `att-*` still works seamlessly (200 OK)
      const presignedAttGet = edge.signBlobPresignedUrl(
        "att-0123456789abcdef-system.pdf",
        "GET",
      );
      const signedAttRes = await fetch(presignedAttGet);
      assert.equal(signedAttRes.status, 200);
      assert.equal(await signedAttRes.text(), "system-artifact");

      // 3. `/blobs/.blob-owners.json` is strictly blocked with 403 Forbidden
      const ownersFileExists = fs.existsSync(path.join(cfg.dataDir, "blobs", ".blob-owners.json"));
      assert.equal(ownersFileExists, true);
      for (const dotUrl of [
        `${edge.listenUrl}/blobs/.blob-owners.json`,
        `${edge.listenUrl}/blobs/%2eblob-owners.json`,
      ]) {
        const leakAttempt = await fetch(dotUrl, {
          headers: { Authorization: `Bearer ${jwtTenantB}` },
        });
        assert.equal(leakAttempt.status, 403);
      }
    } finally {
      await edge.close();
      auth.close();
    }
  });

  it("5. boots full OpenGrokBotService with upgraded BoxVncGatewayProxy, launches real Grok Bot 1.17.0 on isolated Xvfb (162..189), and captures UI screenshot", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const adminPassword = "m3-t3-desktop-pass";
    const runtimeConfig: OpenGrokBotConfig = {
      ...loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: path.join(tmpRoot, "e2e-desktop-service"),
        ADMIN_LOGIN_PASSWORD: adminPassword,
        JWT_SECRET: "m3-t3-e2e-desktop-jwt-secret",
      }),
    };
    fs.mkdirSync(runtimeConfig.dataDir, { recursive: true });
    fs.mkdirSync(runtimeConfig.cursorScratchDir, { recursive: true });

    const auth = new PkceAuthController(runtimeConfig);
    const ledgerDb = new ServerTranscriptLedgerDb({ dataDir: runtimeConfig.dataDir });
    const watchHub = new WatchGrokBotTranscriptsHub({
      ledger: ledgerDb,
      heartbeatIntervalMs: 250,
    });
    const workerPool = new WorkerPoolRegistry(runtimeConfig, {
      inMemory: true,
      workers: [
        {
          workerId: workerA.workerId,
          host: "127.0.0.1",
          gatewayPort: workerA.gatewayPort,
          vncPort: workerA.vncPort,
          forkVncPort: workerA.forkVncPort,
          gatewayToken: workerA.gatewayToken,
        },
      ],
    });

    let host: BootedOpenSandHost | undefined;
    let httpServer: HttpEdgeServer | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;
    let clientTmp: string | undefined;

    try {
      host = await bootOpenSandHost(runtimeConfig, {
        transcriptPublishDebounceMs: 15,
        commitSink: {
          putBlob: (blobHash, bytes) => ledgerDb.stagePublisherBlob(blobHash, bytes),
          commit: (batch) => ledgerDb.commitFromPublisher(batch),
        },
      });

      const serviceAdapter = new GrokBotServiceAdapter({
        config: runtimeConfig,
        auth,
        host,
        ledgerDb,
        watchHub,
        userComputerHeartbeatMs: 120,
      });

      const boxProxy = new BoxVncGatewayProxy(runtimeConfig, {
        workerPool,
        auth,
      });

      httpServer = new HttpEdgeServer({
        config: runtimeConfig,
        auth,
        codec: new ConnectCodec(),
        boxProxy,
        dispatcher: serviceAdapter.createDispatcher(),
      });

      const boundPort = await httpServer.listen();
      runtimeConfig.listenPort = boundPort;
      runtimeConfig.publicBaseUrl = httpServer.listenUrl;
      const baseUrl = httpServer.listenUrl;

      // Obtain an owner access token via PKCE to seed 1:1 conversations and verify live BoxVncGatewayProxy on the same edge
      const seedVerifier = crypto.randomBytes(32).toString("base64url");
      const seedChallenge = crypto.createHash("sha256").update(seedVerifier, "utf8").digest("base64url");
      const seedUuid = crypto.randomUUID();
      await fetch(
        `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(seedChallenge)}&uuid=${encodeURIComponent(seedUuid)}&mode=login&redirectTarget=sand`,
      );
      await fetch(`${baseUrl}/loginDeepControl`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          uuid: seedUuid,
          challenge: seedChallenge,
          password: adminPassword,
          action: "approve",
        }),
      });
      const seedPollRes = await fetch(
        `${baseUrl}/auth/poll?uuid=${encodeURIComponent(seedUuid)}&verifier=${encodeURIComponent(seedVerifier)}`,
      );
      assert.equal(seedPollRes.status, 200);
      const { accessToken: ownerToken } = (await seedPollRes.json()) as { accessToken: string };

      // Verify live BoxVncGatewayProxy routes on this running service instance
      const sbEndpoints = workerPool.buildEnsureSandBoxEndpoints({
        userId: 1,
        publicBaseUrl: baseUrl,
      });
      const liveVncRes = await fetch(sbEndpoints.vncUrl);
      assert.equal(liveVncRes.status, 200);
      const liveCookie = extractCookieValueAndAttrs(
        liveVncRes.headers.get("set-cookie"),
        VNC_SESSION_COOKIE_NAME,
      );
      const liveRfbRes = await fetch(`${baseUrl}/box-vnc/worker-a/core/rfb.js`, {
        headers: { Cookie: `${VNC_SESSION_COOKIE_NAME}=${encodeURIComponent(liveCookie.value)}` },
      });
      assert.equal(liveRfbRes.status, 200);
      const liveGwHealth = await fetch(`${baseUrl}/box-gateway/worker-a/health`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(liveGwHealth.status, 200);

      // Seed 6 standard 1:1 Temporal Bot conversations (keeping pinnedAgents: [] so vertical list + 1:1 single large colored Bot avatar render)
      const botSpecs = [
        { name: "Fork VNC Window Tunnel", color: "#06b6d4", msg: "Fork display=2 routed cleanly to worker-a:6081 (/websockify?token=2)." },
        { name: "Gateway Header Guard", color: "#f59e0b", msg: "Stripped Origin & client credentials; injected SANDBOX_GATEWAY_TOKEN on :1340." },
        { name: "SSE ForeverBox Stream", color: "#ec4899", msg: "Real-time /box-gateway/worker-a/events SSE stream flushed with instant abort propagation." },
        { name: "Path Cookie Subresource", color: "#8b5cf6", msg: "HttpOnly SameSite=Lax Path=/box-vnc/worker-a/ cookie verified for Kit() ES modules." },
        { name: "Tenant Lease Isolation", color: "#10b981", msg: "Cross-tenant worker access and revoked leases blocked immediately with HTTP 403." },
        { name: "VNC Gateway Sentinel", color: "#3b82f6", msg: "All same-origin VNC, Fork-VNC, Websockify, and :1340 Gateway RBAC checks active." },
      ];

      const sessionStore = host.extensions.api(portedCore.HostExtensions.Session).store;
      let primaryBotId = "";
      let tsCursor = Date.now() - 30_000;

      for (const spec of botSpecs) {
        const created = await host.sandHost.transcript.createAgent(
          {
            name: spec.name,
            description: `M3-T3 ${spec.name}`,
            avatarColor: spec.color,
          },
          "user",
          { harness: "temporal", isIntroductionSuppressed: true, isKickstartRequested: false },
        );
        const agentId = String(created.agent.id);
        primaryBotId = agentId;
        tsCursor += 3_000;

        await sessionStore.withAgentDb(agentId, async (db: PortedCoreNamespace.SandAgentDb) => {
          db.appendTranscriptEntries([
            {
              kind: "message",
              id: `m3t3-u-${agentId}`,
              role: "user",
              content: `Verify M3-T3 same-origin BoxVncGatewayProxy status for ${spec.name}.`,
              timestampMs: tsCursor,
            },
            {
              kind: "send-message",
              id: `m3t3-b-${agentId}`,
              timestampMs: tsCursor + 1000,
              message: {
                type: "text",
                content: spec.msg,
              },
            },
          ]);
        });
      }

      // Add detailed verification summary dialogue to the top/main 1:1 bot (`VNC Gateway Sentinel`)
      await sessionStore.withAgentDb(primaryBotId, async (db: PortedCoreNamespace.SandAgentDb) => {
        const tNow = Date.now();
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: "m3t3-main-user-2",
            role: "user",
            content:
              "Confirm /box-vnc/<id>/* Cookie RBAC, root WS /websockify (:6080 & :6081), and /box-gateway/<id>/* :1340 allowlist.",
            timestampMs: tNow - 2000,
          },
          {
            kind: "send-message",
            id: "m3t3-main-bot-2",
            timestampMs: tNow - 1000,
            message: {
              type: "text",
              content:
                "BoxVncGatewayProxy v0.3.0 ready:\n• /box-vnc/worker-a/* & /box-fork-vnc/worker-a/* protected by Path-Scoped HttpOnly cookies + live lease RBAC.\n• WS /websockify full-duplex RFB binary tunnel verified for primary (:6080) and forked windows (display>=2 -> :6081).\n• /box-gateway/worker-a/* enforces the 9-route :1340 allowlist (/local-exec & /webauthn blocked with 403) and rewrites Authorization.",
            },
          },
        ]);
      });

      await waitFor(
        () => ledgerDb.listTranscriptEntries({ agentId: primaryBotId }).entries.length >= 4,
        5_000,
        50,
        "seeded M3-T3 conversation entries published to ServerTranscriptLedgerDb",
      );

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: primaryBotId },
        ownerToken,
      );
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
        { pinnedAgents: { agentIds: [] }, hasSeenOnboarding: true },
        ownerToken,
      );

      // Strictly allocate Xvfb inside M3-T3 dedicated range 162..189!
      const displayNum = findFreeDisplay(162, 189);
      assert.ok(displayNum >= 162 && displayNum <= 189, `Display :${displayNum} must stay within 162..189`);
      const display = `:${displayNum}`;
      clientTmp = fs.mkdtempSync(`/tmp/ogbs-m3t3-${displayNum}-`);
      fs.mkdirSync(path.dirname(SCREENSHOT_VNC_PROXY), { recursive: true });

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

      const recordedOffset = httpServer.getRecordedRequests().length;

      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5_000, 60, "Xvfb socket");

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
            const out = execFileSync("/usr/bin/xdotool", ["search", "--onlyvisible", "--name", "."], {
              env: { ...process.env, DISPLAY: display },
              encoding: "utf8",
            }).trim();
            const ids = out.split(/\s+/).filter(Boolean);
            if (ids.length > 0) {
              winId = ids[ids.length - 1]!;
              return true;
            }
          } catch {}
          return false;
        },
        18_000,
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

      await sleep(1800);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs.readFileSync(browserUrlsLog, "utf8").split(/\r?\n/).filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      if (!findOpenedLoginUrl() && auth.listPendingChallenges().length === 0) {
        const candidateClicks: Array<[number, number]> = [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ];
        for (const [x, y] of candidateClicks) {
          if (findOpenedLoginUrl() || auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(300);
        }
        if (!findOpenedLoginUrl() && auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(350);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || auth.listPendingChallenges().length > 0,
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
          body: JSON.stringify({ uuid, challenge, password: adminPassword, action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = auth.listPendingChallenges()[0]!;
        auth.approveChallenge(pending.uuid, adminPassword);
      }

      await waitFor(
        () => {
          const reqs = httpServer!.getRecordedRequests().slice(recordedOffset);
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200);
          return hasPoll200 && hasListAgents;
        },
        18_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      try {
        const out = execFileSync("/usr/bin/xdotool", ["search", "--onlyvisible", "--name", "."], {
          env: { ...process.env, DISPLAY: display },
          encoding: "utf8",
        }).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          execFileSync(
            "/usr/bin/xdotool",
            ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}

      await sleep(400);

      // Select top row (row 0 = VNC Gateway Sentinel) and capture real Grok Bot 1.17.0 UI screenshot
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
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
          SCREENSHOT_VNC_PROXY,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_VNC_PROXY), true);
      const stat = fs.statSync(SCREENSHOT_VNC_PROXY);
      assert.ok(stat.size > 40 * 1024, `Expected real Grok Bot 1.17.0 UI screenshot > 40KB, got ${stat.size} bytes`);

      const unexpected5xx = httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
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
      await sleep(200);
      if (clientTmp && fs.existsSync(clientTmp)) {
        fs.rmSync(clientTmp, { recursive: true, force: true });
      }
      await httpServer?.close();
      await watchHub.close();
      await host?.shutdown();
      workerPool.close();
      ledgerDb.close();
      auth.close();
    }
  });
});
