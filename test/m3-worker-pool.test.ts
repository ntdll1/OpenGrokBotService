import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type {
  BoxEnvironmentUpdate,
  EnsureWindowOptions,
  ExecutorResourceAccessor,
  ReadyBoxConnection,
  SandBoxWindow,
  SandContext,
} from "../src/ported/e4c9fc7-core.cjs";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  DEFAULT_NETWORK_TOKEN_TTL_MS,
  NETWORK_TOKEN_SUBKEY_CONTEXT,
  WORKER_ID_PATTERN,
  WorkerAccessError,
  WorkerPoolRegistry,
  assertValidWorkerId,
  buildBoxGatewayUrl,
  buildForkVncBaseUrl,
  buildForkWindowVncUrl,
  buildPrimaryVncUrl,
  deriveNetworkTokenSubkey,
  isValidWorkerId,
  normalizeWorkerEndpoint,
  parseSandboxWorkersJson,
  type IRemoteFileBox,
  type IRoutingWorkerSandBox,
  type WorkerEndpoint,
} from "../src/ogbs/box/worker-pool-registry.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("1. Pool initialization: disabled state, single SANDBOX_EXEC_URL worker, multi-worker SANDBOX_WORKERS_JSON, and strict workerId whitelist", async (t) => {
  const tmpDir = makeTempDir("ogbs-m3-t0-init-");
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1a. Disabled state when SANDBOX_EXEC_URL is unset and no explicit workers exist
  const disabledConfig = loadOpenGrokBotConfig({
    DATA_DIR: path.join(tmpDir, "disabled"),
    JWT_SECRET: "test-jwt-secret-disabled",
  });
  assert.equal(disabledConfig.sandboxEnabled, false);

  const disabledPool = new WorkerPoolRegistry(disabledConfig, {
    inMemory: true,
    env: {},
  });
  t.after(() => disabledPool.close());
  assert.equal(disabledPool.isEnabled(), false);
  assert.deepEqual(disabledPool.listWorkers(), []);
  assert.equal(disabledPool.assignWorkerForUser(1), undefined);
  assert.equal(disabledPool.tryBuildEnsureSandBoxEndpoints({ userId: 1 }), null);

  // 1b. Single-worker initialization from SANDBOX_EXEC_URL + peer/gateway tokens
  const singleConfig = loadOpenGrokBotConfig({
    DATA_DIR: path.join(tmpDir, "single"),
    JWT_SECRET: "test-jwt-secret-single",
    SANDBOX_WORKER_ID: "sand-worker.01_a",
    SANDBOX_EXEC_URL: "http://10.20.30.40:21337",
    SANDBOX_WINDOW_ROUTER_URL: "http://10.20.30.40:21339",
    SANDBOX_GATEWAY_URL: "http://10.20.30.40:21340",
    SANDBOX_VNC_URL: "http://10.20.30.40:26080",
    SANDBOX_FORK_VNC_URL: "http://10.20.30.40:26081",
    SANDBOX_EXEC_TOKEN: "exec-tok-1",
    SANDBOX_EXEC_PEER_TOKEN: "peer-tok-secret",
    SANDBOX_GATEWAY_TOKEN: "gw-tok-secret",
  });
  assert.equal(singleConfig.sandboxEnabled, true);

  const singlePool = new WorkerPoolRegistry(singleConfig, {
    inMemory: true,
    env: {},
  });
  t.after(() => singlePool.close());
  assert.equal(singlePool.isEnabled(), true);

  const singleWorkers = singlePool.listWorkers();
  assert.equal(singleWorkers.length, 1);
  const w0 = singleWorkers[0]!;
  assert.equal(w0.workerId, "sand-worker.01_a");
  assert.equal(w0.host, "10.20.30.40");
  assert.equal(w0.execPort, 21337);
  assert.equal(w0.windowRouterPort, 21339);
  assert.equal(w0.gatewayPort, 21340);
  assert.equal(w0.vncPort, 26080);
  assert.equal(w0.forkVncPort, 26081);
  assert.equal(w0.execToken, "exec-tok-1");
  assert.equal(w0.execPeerToken, "peer-tok-secret");
  assert.equal(w0.gatewayToken, "gw-tok-secret");
  assert.equal(w0.enabled, true);
  assert.equal(w0.healthy, true);
  assert.equal(w0.execBaseUrl, "http://10.20.30.40:21337");
  assert.equal(w0.windowRouterBaseUrl, "http://10.20.30.40:21339");
  assert.equal(w0.gatewayBaseUrl, "http://10.20.30.40:21340");
  assert.equal(w0.vncBaseUrl, "http://10.20.30.40:26080");
  assert.equal(w0.forkVncBaseUrl, "http://10.20.30.40:26081");

  // 1c. Multi-worker JSON pool via env.SANDBOX_WORKERS_JSON (even when SANDBOX_EXEC_URL is unset)
  const workersJson = JSON.stringify([
    {
      workerId: "worker-alpha",
      host: "10.10.0.11",
      execPort: 1337,
      windowRouterPort: 1339,
      gatewayPort: 1340,
      vncPort: 6080,
      forkVncPort: 6081,
      execToken: "local",
      execPeerToken: "peer-alpha",
      gatewayToken: "gw-alpha",
    },
    {
      workerId: "worker-ipv6",
      host: "::1",
      execPort: 31337,
      gatewayToken: "gw-v6",
    },
  ]);

  const multiPool = new WorkerPoolRegistry(disabledConfig, {
    inMemory: true,
    env: { SANDBOX_WORKERS_JSON: workersJson },
  });
  t.after(() => multiPool.close());
  assert.equal(multiPool.isEnabled(), true);
  assert.equal(multiPool.listWorkers().length, 2);

  const ipv6Worker = multiPool.getWorker("worker-ipv6");
  assert.ok(ipv6Worker);
  assert.equal(ipv6Worker.host, "::1");
  assert.equal(ipv6Worker.execBaseUrl, "http://[::1]:31337");
  assert.equal(ipv6Worker.windowRouterPort, 1339);
  assert.equal(ipv6Worker.execToken, "local");

  // 1d. Strict workerId whitelist validation: blocks path traversal, slashes, whitespace, empty, >64 chars
  assert.equal(WORKER_ID_PATTERN.test("worker-01.prod_a"), true);
  assert.equal(isValidWorkerId("worker-01.prod_a"), true);
  assert.equal(assertValidWorkerId("worker-01.prod_a"), "worker-01.prod_a");

  const invalidIds = [
    "",
    ".",
    "..",
    "../etc",
    "../etc/passwd",
    "worker..1",
    "worker/1",
    "worker\\1",
    " worker-1",
    "worker-1 ",
    "worker 1",
    "worker\n1",
    "worker?token=1",
    "worker#frag",
    "a".repeat(65),
  ];

  for (const badId of invalidIds) {
    assert.equal(isValidWorkerId(badId), false, `Expected "${badId}" to be rejected`);
    assert.throws(
      () => assertValidWorkerId(badId),
      (err: unknown) =>
        err instanceof WorkerAccessError &&
        err.code === "INVALID_WORKER_ID" &&
        err.statusCode === 400,
    );
    assert.throws(
      () =>
        normalizeWorkerEndpoint({
          workerId: badId,
          host: "127.0.0.1",
        }),
      (err: unknown) => err instanceof WorkerAccessError && err.code === "INVALID_WORKER_ID",
    );
  }

  assert.throws(
    () => parseSandboxWorkersJson('{"not":"an-array"}'),
    (err: unknown) => err instanceof WorkerAccessError && err.code === "INVALID_WORKER_CONFIG",
  );
  assert.throws(
    () => parseSandboxWorkersJson("[invalid-json"),
    (err: unknown) => err instanceof WorkerAccessError && err.code === "INVALID_WORKER_CONFIG",
  );
});

test("2. Multi-tenant exclusive-per-user SQLite persistence, restart recovery, 403/404 RBAC, health failover, and agentId -> userId -> workerId routing", async (t) => {
  const tmpDir = makeTempDir("ogbs-m3-t0-sqlite-");
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  let nowMs = 1_767_225_600_000;
  const config = loadOpenGrokBotConfig({
    DATA_DIR: tmpDir,
    JWT_SECRET: "sqlite-rbac-secret-key",
    PUBLIC_BASE_URL: "https://grokbot.internal:8443",
  });

  const workerDefs = [
    {
      workerId: "worker-a",
      host: "10.0.1.10",
      execPort: 1337,
      gatewayToken: "gw-a",
    },
    {
      workerId: "worker-b",
      host: "10.0.1.11",
      execPort: 1337,
      gatewayToken: "gw-b",
    },
  ];

  // Phase A: Initial assignment & exclusive-per-user isolation
  const pool1 = new WorkerPoolRegistry(config, {
    workers: workerDefs,
    now: () => nowMs,
  });

  const dbPath = path.join(tmpDir, "worker-pool.db");
  assert.equal(fs.existsSync(dbPath), true);

  // Verify SQLite WAL pragma and required tables
  const inspectorDb = new DatabaseSync(dbPath, { readOnly: true });
  const journalModeRow = inspectorDb.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
  assert.equal(journalModeRow.journal_mode.toLowerCase(), "wal");
  inspectorDb.close();

  // User 101 gets worker-a idempotently across multiple calls and agents
  const assignedA1 = pool1.assignWorkerForUser(101);
  assert.ok(assignedA1);
  assert.equal(assignedA1.workerId, "worker-a");
  assert.equal(pool1.assignWorkerForUser(101)?.workerId, "worker-a");
  assert.equal(pool1.assignWorkerForUser("101", "agent-101-main")?.workerId, "worker-a");

  // Bind a second agent to User 101 without calling assignWorkerForUser directly
  pool1.bindAgentToUser("agent-101-coder", 101);
  assert.equal(pool1.resolveWorkerForAgent("agent-101-coder")?.workerId, "worker-a");

  // User 202 must NEVER get User 101's worker-a; gets worker-b
  nowMs += 5_000;
  const assignedB1 = pool1.assignWorkerForUser(202, "agent-202-main");
  assert.ok(assignedB1);
  assert.equal(assignedB1.workerId, "worker-b");

  // User 303 cannot be assigned ANY worker because both worker-a and worker-b are exclusively leased
  const assignedC1 = pool1.assignWorkerForUser(303);
  assert.equal(assignedC1, undefined);
  assert.throws(
    () => pool1.buildEnsureSandBoxEndpoints({ userId: 303 }),
    (err: unknown) =>
      err instanceof WorkerAccessError &&
      err.statusCode === 503 &&
      err.code === "NO_WORKER_AVAILABLE",
  );

  // Cross-tenant RBAC checks (Kit() host-cache defense on /box-vnc/<worker_id>/*)
  assert.equal(pool1.canUserAccessWorker(101, "worker-a"), true);
  assert.equal(pool1.canUserAccessWorker("101", "worker-a"), true);
  assert.equal(pool1.canUserAccessWorker(101, "worker-b"), false);
  assert.equal(pool1.canUserAccessWorker(202, "worker-a"), false);
  assert.equal(pool1.canUserAccessWorker(202, "worker-b"), true);
  assert.equal(pool1.canUserAccessWorker(202, "../etc"), false);

  assert.equal(pool1.assertUserCanAccessWorker(101, "worker-a").workerId, "worker-a");

  // Cross-user access throws 403 WORKER_FORBIDDEN
  assert.throws(
    () => pool1.assertUserCanAccessWorker(202, "worker-a"),
    (err: unknown) =>
      err instanceof WorkerAccessError &&
      err.statusCode === 403 &&
      err.code === "WORKER_FORBIDDEN" &&
      err.workerId === "worker-a",
  );

  // Non-existent worker throws 404 WORKER_NOT_FOUND
  assert.throws(
    () => pool1.assertUserCanAccessWorker(101, "worker-nonexistent"),
    (err: unknown) =>
      err instanceof WorkerAccessError &&
      err.statusCode === 404 &&
      err.code === "WORKER_NOT_FOUND",
  );

  // Path traversal workerId throws 400 INVALID_WORKER_ID
  assert.throws(
    () => pool1.assertUserCanAccessWorker(101, "../worker-a"),
    (err: unknown) =>
      err instanceof WorkerAccessError &&
      err.statusCode === 400 &&
      err.code === "INVALID_WORKER_ID",
  );

  // Unbound agent resolves to undefined without fallbackUserId, and resolves cleanly with fallbackUserId
  assert.equal(pool1.resolveWorkerForAgent("unbound-agent-xyz"), undefined);
  assert.equal(pool1.resolveWorkerForAgent("unbound-agent-for-202", 202)?.workerId, "worker-b");

  pool1.close();

  // Phase B: Restart recovery from persisted worker-pool.db
  nowMs += 60_000;
  const pool2 = new WorkerPoolRegistry(config, {
    workers: [
      ...workerDefs,
      {
        workerId: "worker-c",
        host: "10.0.1.12",
        execPort: 1337,
        gatewayToken: "gw-c",
      },
    ],
    now: () => nowMs,
  });
  t.after(() => pool2.close());

  assert.equal(pool2.canUserAccessWorker(101, "worker-a"), true);
  assert.equal(pool2.canUserAccessWorker(202, "worker-b"), true);
  assert.equal(pool2.canUserAccessWorker(202, "worker-a"), false);
  assert.equal(pool2.assignWorkerForUser(101)?.workerId, "worker-a");
  assert.equal(pool2.resolveWorkerForAgent("agent-101-coder")?.workerId, "worker-a");
  assert.equal(pool2.resolveWorkerForAgent("agent-202-main")?.workerId, "worker-b");

  // Unhealthy worker is skipped for new user allocation
  const unhealthyUpdate = pool2.setWorkerHealth("worker-c", false);
  assert.equal(unhealthyUpdate?.healthy, false);
  assert.equal(unhealthyUpdate?.lastCheckedAtMs, nowMs);
  assert.equal(pool2.assignWorkerForUser(303), undefined);

  // Restoring health allows User 303 to claim worker-c
  pool2.setWorkerHealth("worker-c", true);
  assert.equal(pool2.assignWorkerForUser(303)?.workerId, "worker-c");

  // Shared mode opt-in test (isolated in-memory DB)
  const sharedPool = new WorkerPoolRegistry(config, {
    inMemory: true,
    isolationMode: "shared",
    workers: [{ workerId: "shared-1", host: "10.0.9.1" }],
  });
  t.after(() => sharedPool.close());
  assert.equal(sharedPool.getIsolationMode(), "shared");
  assert.equal(sharedPool.assignWorkerForUser("alice")?.workerId, "shared-1");
  assert.equal(sharedPool.assignWorkerForUser("bob")?.workerId, "shared-1");
  assert.equal(sharedPool.canUserAccessWorker("alice", "shared-1"), true);
  assert.equal(sharedPool.canUserAccessWorker("bob", "shared-1"), true);
});

test("3. HMAC-SHA256 network_token minting, constant-time anti-tampering, TTL expiry, expectedWorkerId check, and real-time lease revocation", async (t) => {
  let nowMs = 1_767_300_000_000;
  const jwtSecret = "super-secret-control-plane-jwt-key-0123456789";

  const config = loadOpenGrokBotConfig({
    JWT_SECRET: jwtSecret,
    PUBLIC_BASE_URL: "http://127.0.0.1:8443",
  });

  // Verify subkey derivation matches HMAC-SHA256("ogbs:sandbox-network-token:v1", jwtSecret)
  const expectedSubkey = crypto
    .createHmac("sha256", Buffer.from(jwtSecret, "utf8"))
    .update(NETWORK_TOKEN_SUBKEY_CONTEXT, "utf8")
    .digest();
  assert.equal(deriveNetworkTokenSubkey(jwtSecret).equals(expectedSubkey), true);

  const pool = new WorkerPoolRegistry(config, {
    inMemory: true,
    now: () => nowMs,
    workers: [
      { workerId: "worker-1", host: "10.1.0.1" },
      { workerId: "worker-2", host: "10.1.0.2" },
    ],
  });
  t.after(() => pool.close());

  const w1 = pool.assignWorkerForUser(42, "agent-42");
  const w2 = pool.assignWorkerForUser(99, "agent-99");
  assert.equal(w1?.workerId, "worker-1");
  assert.equal(w2?.workerId, "worker-2");

  // Unauthorized minting attempt (User 42 trying to mint token for User 99's worker-2) throws 403
  assert.throws(
    () => pool.mintNetworkToken({ userId: 42, workerId: "worker-2" }),
    (err: unknown) =>
      err instanceof WorkerAccessError &&
      err.statusCode === 403 &&
      err.code === "WORKER_FORBIDDEN",
  );

  // Authorized minting succeeds with compact base64url(payload).base64url(mac)
  const token = pool.mintNetworkToken({ userId: 42, workerId: "worker-1" });
  const parts = token.split(".");
  assert.equal(parts.length, 2);

  const claims = pool.verifyNetworkToken(token);
  assert.deepEqual(claims, {
    userId: 42,
    workerId: "worker-1",
    iatMs: nowMs,
    expMs: nowMs + DEFAULT_NETWORK_TOKEN_TTL_MS,
    scope: "sandbox-network",
  });

  // expectedWorkerId matching vs cross-worker confusion interception
  assert.ok(pool.verifyNetworkToken(token, { expectedWorkerId: "worker-1" }));
  assert.equal(pool.verifyNetworkToken(token, { expectedWorkerId: "worker-2" }), null);
  assert.equal(pool.verifyNetworkToken(token, { expectedWorkerId: "../worker-1" }), null);

  // Anti-tampering checks: payload mutation, signature mutation (including last char bit-flip), wrong secret
  const forgedClaims = Buffer.from(
    JSON.stringify({
      userId: 42,
      workerId: "worker-2",
      iatMs: nowMs,
      expMs: nowMs + DEFAULT_NETWORK_TOKEN_TTL_MS,
      scope: "sandbox-network",
    }),
    "utf8",
  ).toString("base64url");
  assert.equal(pool.verifyNetworkToken(`${forgedClaims}.${parts[1]}`), null);

  const macStr = parts[1]!;
  const lastChar = macStr[macStr.length - 1]!;
  const mutatedLastChar = lastChar === "A" ? "B" : "A";
  const mutatedMacToken = `${parts[0]}.${macStr.slice(0, -1)}${mutatedLastChar}`;
  assert.equal(pool.verifyNetworkToken(mutatedMacToken), null);

  assert.equal(pool.verifyNetworkToken(""), null);
  assert.equal(pool.verifyNetworkToken("not-a-valid-token"), null);
  assert.equal(pool.verifyNetworkToken(`${token}.extra`), null);
  assert.equal(pool.verifyNetworkToken(`${token}=`), null);

  // Token signed with a different jwtSecret must be rejected
  const otherSecretConfig = loadOpenGrokBotConfig({
    JWT_SECRET: "different-jwt-secret-key",
  });
  const otherPool = new WorkerPoolRegistry(otherSecretConfig, {
    inMemory: true,
    now: () => nowMs,
    workers: [{ workerId: "worker-1", host: "10.1.0.1" }],
  });
  t.after(() => otherPool.close());
  otherPool.assignWorkerForUser(42);
  assert.equal(otherPool.verifyNetworkToken(token), null);

  // TTL expiration checks: valid at expMs - 1, rejected at expMs and expMs + 1
  const expMs = nowMs + DEFAULT_NETWORK_TOKEN_TTL_MS;
  assert.ok(pool.verifyNetworkToken(token, { nowMs: expMs - 1 }));
  assert.equal(pool.verifyNetworkToken(token, { nowMs: expMs }), null);
  assert.equal(pool.verifyNetworkToken(token, { nowMs: expMs + 10_000 }), null);

  // Real-time RBAC invalidation upon worker disable, lease revocation, or worker removal
  pool.setWorkerEnabled("worker-1", false);
  assert.equal(pool.verifyNetworkToken(token), null);
  // Stateless mode (checkLeaseRbac: false) still validates signature & TTL when explicitly requested
  assert.ok(pool.verifyNetworkToken(token, { checkLeaseRbac: false }));

  pool.setWorkerEnabled("worker-1", true);
  assert.ok(pool.verifyNetworkToken(token));

  // Revoke User 42's lease -> immediate RBAC failure on both verifyNetworkToken and assertUserCanAccessWorker
  const revokedRows = pool.revokeUserLease(42, "worker-1");
  assert.ok(revokedRows >= 1);
  assert.equal(pool.canUserAccessWorker(42, "worker-1"), false);
  assert.equal(pool.verifyNetworkToken(token), null);
  assert.throws(
    () => pool.assertUserCanAccessWorker(42, "worker-1"),
    (err: unknown) => err instanceof WorkerAccessError && err.statusCode === 403,
  );

  // Freed worker-1 can now be cleanly allocated to a new tenant (User 777)
  const reassigned = pool.assignWorkerForUser(777);
  assert.equal(reassigned?.workerId, "worker-1");
  assert.equal(pool.canUserAccessWorker(777, "worker-1"), true);
});

test("4. EnsureSandBox URL builder compliance with Grok Bot 1.17.0 (iot / xv / bPn / mg / Kit) and IRemoteFileBox / IRoutingWorkerSandBox contract freeze", async (t) => {
  const nowMs = 1_767_400_000_000;
  const config = loadOpenGrokBotConfig({
    JWT_SECRET: "url-contract-jwt-secret",
    PUBLIC_BASE_URL: "https://sandbox-edge.example.com:8443///",
  });

  const pool = new WorkerPoolRegistry(config, {
    inMemory: true,
    now: () => nowMs,
    workers: [
      {
        workerId: "worker_prod.01",
        host: "10.99.0.5",
        execPort: 1337,
        windowRouterPort: 1339,
        gatewayPort: 1340,
        vncPort: 6080,
        forkVncPort: 6081,
        gatewayToken: "internal-secret-never-in-url",
      },
    ],
  });
  t.after(() => pool.close());

  const endpoints = pool.buildEnsureSandBoxEndpoints({
    userId: 7,
    agentId: "agent-desktop",
    ttlMs: 1800_000,
  });

  assert.equal(endpoints.worker.workerId, "worker_prod.01");
  assert.equal(endpoints.expiresAtMs, nowMs + 1800_000);
  assert.equal(endpoints.credentialsRefreshAfterSeconds, 1350);
  assert.ok(endpoints.networkToken.length > 32);

  // Never leak container SANDBOX_GATEWAY_TOKEN in northbound URLs or tokens
  assert.equal(endpoints.vncUrl.includes("internal-secret-never-in-url"), false);
  assert.equal(endpoints.gatewayUrl.includes("internal-secret-never-in-url"), false);
  assert.equal(endpoints.forkVncBaseUrl.includes("internal-secret-never-in-url"), false);

  // 4a. Primary VNC URL (xv() uses verbatim; bPn() & noVNC resolve ?path= relative to url.origin root)
  const parsedVnc = new URL(endpoints.vncUrl);
  assert.equal(parsedVnc.origin, "https://sandbox-edge.example.com:8443");
  assert.equal(parsedVnc.pathname, "/box-vnc/worker_prod.01/vnc.html");
  assert.equal(parsedVnc.searchParams.get("path"), "box-vnc/worker_prod.01/websockify");
  assert.equal(parsedVnc.searchParams.get("network_token"), endpoints.networkToken);
  assert.equal(
    endpoints.vncUrl,
    buildPrimaryVncUrl(
      "https://sandbox-edge.example.com:8443",
      "worker_prod.01",
      endpoints.networkToken,
    ),
  );

  // Verify token extracted from ?network_token= passes path-scoped worker RBAC
  const verifiedFromQuery = pool.verifyNetworkToken(
    parsedVnc.searchParams.get("network_token")!,
    { expectedWorkerId: "worker_prod.01" },
  );
  assert.ok(verifiedFromQuery);
  assert.equal(verifiedFromQuery.userId, 7);

  // 4b. Fork VNC base URL & 1.17.0 mg() secondary window WebSocket resolution to root /websockify
  assert.equal(
    endpoints.forkVncBaseUrl,
    "https://sandbox-edge.example.com:8443/box-fork-vnc/worker_prod.01",
  );
  assert.equal(
    endpoints.forkVncBaseUrl,
    buildForkVncBaseUrl("https://sandbox-edge.example.com:8443/", "worker_prod.01"),
  );

  const forkWin2Url = buildForkWindowVncUrl(
    "https://sandbox-edge.example.com:8443",
    "worker_prod.01",
    2,
    endpoints.networkToken,
  );
  const parsedForkWin2 = new URL(forkWin2Url);
  assert.equal(parsedForkWin2.pathname, "/box-fork-vnc/worker_prod.01/vnc.html");
  assert.equal(parsedForkWin2.searchParams.get("network_token"), endpoints.networkToken);
  assert.equal(
    parsedForkWin2.searchParams.get("path"),
    `websockify?token=2&network_token=${endpoints.networkToken}`,
  );

  // 4c. Same-origin :1340 gateway URL
  assert.equal(
    endpoints.gatewayUrl,
    "https://sandbox-edge.example.com:8443/box-gateway/worker_prod.01",
  );
  assert.equal(
    endpoints.gatewayUrl,
    buildBoxGatewayUrl("https://sandbox-edge.example.com:8443/", "worker_prod.01"),
  );

  // 4d. Compile-time & runtime verification of frozen IRemoteFileBox & IRoutingWorkerSandBox contracts
  const uploadedFiles = new Map<string, Buffer>();
  const mockRoutingBox: IRoutingWorkerSandBox = {
    async isAvailable(agentId?: string): Promise<boolean> {
      return agentId ? Boolean(pool.resolveWorkerForAgent(agentId)) : pool.isEnabled();
    },
    async ensureReady(_ctx: SandContext, agentId: string): Promise<ReadyBoxConnection> {
      const worker = pool.resolveWorkerForAgent(agentId);
      if (!worker) {
        throw new Error(`No worker for ${agentId}`);
      }
      return {
        boxId: worker.workerId,
        resourceAccessor: {
          get: () => undefined,
        } as ExecutorResourceAccessor,
      };
    },
    async uploadFile(
      _ctx: SandContext,
      agentId: string,
      boxPath: string,
      data: Uint8Array,
    ): Promise<void> {
      uploadedFiles.set(`${agentId}:${boxPath}`, Buffer.from(data));
    },
    async downloadFile(
      _ctx: SandContext,
      agentId: string,
      boxPath: string,
      opts?: { maxBytes?: number },
    ): Promise<Buffer> {
      const buf = uploadedFiles.get(`${agentId}:${boxPath}`) ?? Buffer.alloc(0);
      if (opts?.maxBytes !== undefined && buf.byteLength > opts.maxBytes) {
        throw new Error("Exceeds maxBytes");
      }
      return buf;
    },
    resolveWorkerForAgent(agentId: string): WorkerEndpoint | undefined {
      return pool.resolveWorkerForAgent(agentId);
    },
    async runState(_ctx: SandContext, agentId: string) {
      return pool.resolveWorkerForAgent(agentId) ? "running" : "absent";
    },
    async ensureWindow(
      _ctx: SandContext,
      _agentId: string,
      windowIndex: number,
      _opts?: EnsureWindowOptions,
    ): Promise<SandBoxWindow> {
      return { windowIndex, display: `:${windowIndex}` };
    },
    async releaseWindow(_ctx: SandContext, _agentId: string): Promise<void> {},
    async agentMcpHost(_ctx: SandContext, _agentId: string): Promise<unknown> {
      return null;
    },
    async applyEnvironment(_ctx: SandContext, _update: BoxEnvironmentUpdate): Promise<void> {},
    async loadMcpServers(_ctx: SandContext, _configJson: string): Promise<unknown> {
      return {};
    },
    async mcpResourceAccessor(_ctx: SandContext): Promise<ExecutorResourceAccessor> {
      return { get: <T>() => undefined as unknown as T };
    },
    listBoxes(): WorkerEndpoint[] {
      return pool.listWorkers();
    },
    maxWindows(): number {
      return 8;
    },
  };

  const fileBoxConsumer: IRemoteFileBox = mockRoutingBox;
  const dummyCtx: SandContext = {};
  assert.equal(await fileBoxConsumer.isAvailable("agent-desktop"), true);
  assert.equal(fileBoxConsumer.resolveWorkerForAgent("agent-desktop")?.workerId, "worker_prod.01");

  const payload = Buffer.from("hello-remote-sandbox", "utf8");
  await fileBoxConsumer.uploadFile(dummyCtx, "agent-desktop", "/workspace/test.txt", payload);
  const downloaded = await fileBoxConsumer.downloadFile(
    dummyCtx,
    "agent-desktop",
    "/workspace/test.txt",
    { maxBytes: 1024 },
  );
  assert.equal(downloaded.toString("utf8"), "hello-remote-sandbox");
});
