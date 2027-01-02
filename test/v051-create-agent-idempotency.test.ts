import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import WebSocket from "ws";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SCREENSHOT_PNG =
  "/home/box/.openclaw/workspace/OpenGrokBotService/artifacts/screenshots/v0.5.1/v051-f1-create-bot-grokbot-117.png";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 100,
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
  if (!pid || pid <= 0) return;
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

async function stopDesktopClientGracefully(proc: ChildProcess | undefined): Promise<void> {
  if (!proc?.pid) return;
  const pid = proc.pid;
  let exited = proc.exitCode !== null || proc.signalCode !== null;
  if (!exited) {
    const onExit = new Promise<void>((resolve) => {
      proc.once("exit", () => {
        exited = true;
        resolve();
      });
    });
    killProcessGroupSafe(pid, "SIGTERM");
    await Promise.race([onExit, sleep(3500)]);
  }
  if (!exited) {
    killProcessGroupSafe(pid, "SIGKILL");
    await sleep(300);
  }
}

async function allocateEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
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

function mintHs256TenantToken(
  jwtSecret: string,
  claims: { userId: number; sub: string; email: string },
): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      userId: claims.userId,
      sub: claims.sub,
      auth_id: claims.sub,
      email: claims.email,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${header}.${payload}`, "utf8")
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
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
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  return { status: res.status, data: data as T };
}

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const getLogin = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(getLogin.status, 200);

  const approve = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid, challenge, password, action: "approve" }),
  });
  assert.equal(approve.status, 200);

  const poll = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(poll.status, 200);
  const payload = (await poll.json()) as { accessToken: string };
  assert.ok(payload.accessToken && payload.accessToken.length > 16);
  return payload.accessToken;
}

describe("V051-F1: CreateGrokBotTemporalAgent client agentId/legacyAgentId preservation, idempotency & Desktop restart stability", () => {
  const ADMIN_PASSWORD = "v051-f1-admin-pass";
  const JWT_SECRET = "v051-f1-jwt-secret-key-0123456789abcdef";

  let tmpRoot: string;
  let dataDir: string;
  let service: RunningOpenGrokBotService | undefined;
  let baseUrl: string;
  let tenantAToken: string;
  let tenantBToken: string;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f1-"));
    dataDir = path.join(tmpRoot, "rpc-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
    });
    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 120,
      watchOptions: { heartbeatIntervalMs: 250 },
    });
    baseUrl = service.listenUrl;
    tenantAToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
    tenantBToken = mintHs256TenantToken(JWT_SECRET, {
      userId: 202,
      sub: "auth0|v051-tenant-b-202",
      email: "tenant-b@ogbs.local",
    });
  });

  after(async () => {
    if (service) {
      await service.shutdown();
      service = undefined;
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Test 1: preserves exact client agentId and legacyAgentId on disk and in Create/List responses (plus CreateGrokBotRoom agentId)", async () => {
    const customAgentId = "df13a374-19f7-48af-b706-e149060c575b";
    const customLegacyId = "legacy-bot-001";

    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: customAgentId,
        legacyAgentId: customLegacyId,
        name: "AlphaCustomIdBot",
        description: "Preserves client-provided UUID and legacy slug",
        title: "Alpha",
        avatarShape: "hexagon",
        avatarColor: "blue",
        purpose: "disk-saver",
        origin: "user",
      },
      tenantAToken,
    );

    assert.equal(createRes.status, 200);
    assert.ok(createRes.data.agent, "CreateGrokBotTemporalAgent must return agent");
    assert.equal(createRes.data.agent.id, customAgentId);
    assert.equal(createRes.data.agent.agentId, customAgentId);
    assert.equal(createRes.data.agent.legacyAgentId, customLegacyId);
    assert.equal(createRes.data.agent.harness, "temporal");
    assert.equal(createRes.data.agent.name, "AlphaCustomIdBot");
    assert.equal(createRes.data.agent.purpose, "disk-saver");

    // Verify on-disk SandAgentSessionStore directory is strictly named after customAgentId
    const tm = service!.host.sandHost.transcript as any;
    assert.equal(Boolean(tm.sessionStore.agentExists(customAgentId)), true);
    const agentDir = String(tm.sessionStore.getAgentDir(customAgentId));
    assert.equal(path.basename(agentDir), customAgentId);
    assert.equal(fs.existsSync(path.join(agentDir, "store.db")), true);

    // Verify legacyAgentId-only request falls back to legacyAgentId cleanly
    const legacyOnlyId = "legacy-only-bot-002";
    const legacyOnlyRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        legacyAgentId: legacyOnlyId,
        name: "LegacyOnlyBot",
      },
      tenantAToken,
    );
    assert.equal(legacyOnlyRes.status, 200);
    assert.equal(legacyOnlyRes.data.agent.id, legacyOnlyId);
    assert.equal(legacyOnlyRes.data.agent.agentId, legacyOnlyId);
    assert.equal(legacyOnlyRes.data.agent.legacyAgentId, legacyOnlyId);
    assert.equal(Boolean(tm.sessionStore.agentExists(legacyOnlyId)), true);

    // Verify CreateGrokBotRoom also preserves client-provided room agentId
    const customRoomId = "a9110c48-77d1-4a2b-9f4e-3029184756ab";
    const roomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        agentId: customRoomId,
        name: "IdentityVerifiedRoom",
        description: "Room preserving clientNonce agentId",
        memberAgentIds: [customAgentId, legacyOnlyId],
      },
      tenantAToken,
    );
    assert.equal(roomRes.status, 200);
    assert.equal(roomRes.data.agent.id, customRoomId);
    assert.equal(roomRes.data.agent.agentId, customRoomId);
    assert.equal(Boolean(tm.sessionStore.agentExists(customRoomId)), true);

    // Verify ListGrokBotAgents agrees 100%
    const listRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(listRes.status, 200);
    const listedAlpha = (listRes.data.agents as any[]).find((a) => a.id === customAgentId);
    assert.ok(listedAlpha, "Custom agentId must appear in ListGrokBotAgents");
    assert.equal(listedAlpha.agentId, customAgentId);
    assert.equal(listedAlpha.legacyAgentId, customLegacyId);

    const listedRoom = (listRes.data.agents as any[]).find((a) => a.id === customRoomId);
    assert.ok(listedRoom, "Custom roomId must appear in ListGrokBotAgents");
    assert.equal(listedRoom.agentId, customRoomId);

    // Path-traversal / malformed agentId must fail cleanly with 400 InvalidArgument
    const invalidRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: "../traversal-attempt",
        name: "BadIdBot",
      },
      tenantAToken,
    );
    assert.equal(invalidRes.status, 400);
  });

  it("Test 2: guarantees sequential & Promise.all concurrent idempotency, survives server restart, and blocks cross-tenant collisions with 403", async () => {
    const customAgentId = "df13a374-19f7-48af-b706-e149060c575b";
    const customLegacyId = "legacy-bot-001";
    const customRoomId = "a9110c48-77d1-4a2b-9f4e-3029184756ab";

    // 2A. Repeat CreateGrokBotTemporalAgent sequentially by agentId, by legacyAgentId only, and with a new retry nonce + same legacyAgentId
    const retryByAgentId = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: customAgentId,
        name: "AlphaCustomIdBot",
      },
      tenantAToken,
    );
    assert.equal(retryByAgentId.status, 200);
    assert.equal(retryByAgentId.data.agent.id, customAgentId);
    assert.equal(retryByAgentId.data.agent.legacyAgentId, customLegacyId);

    const retryByLegacyOnly = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        legacyAgentId: customLegacyId,
        name: "AlphaCustomIdBot",
      },
      tenantAToken,
    );
    assert.equal(retryByLegacyOnly.status, 200);
    assert.equal(retryByLegacyOnly.data.agent.id, customAgentId);
    assert.equal(retryByLegacyOnly.data.agent.agentId, customAgentId);
    assert.equal(retryByLegacyOnly.data.agent.legacyAgentId, customLegacyId);

    const retryByNewNonceSameLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: crypto.randomUUID(),
        legacyAgentId: customLegacyId,
        name: "AlphaCustomIdBot",
      },
      tenantAToken,
    );
    assert.equal(retryByNewNonceSameLegacy.status, 200);
    assert.equal(retryByNewNonceSameLegacy.data.agent.id, customAgentId);
    assert.equal(retryByNewNonceSameLegacy.data.agent.legacyAgentId, customLegacyId);

    // Repeat CreateGrokBotRoom with same customRoomId -> idempotent 200
    const retryRoom = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        agentId: customRoomId,
        name: "IdentityVerifiedRoom",
        memberAgentIds: [customAgentId],
      },
      tenantAToken,
    );
    assert.equal(retryRoom.status, 200);
    assert.equal(retryRoom.data.agent.id, customRoomId);

    // 2B. Promise.all concurrent bursts sharing agentId and/or legacyAgentId
    const concurrentAgentId = "c8241b99-41d2-4d3f-8a11-778899aabbcc";
    const concurrentLegacyId = "legacy-concurrent-burst-01";
    const concurrentResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        callConnectJson(
          baseUrl,
          idx % 2 === 0
            ? "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent"
            : "aiserver.v1.GrokBotService/CreateGrokBotAgent",
          {
            ...(idx === 5 ? {} : { agentId: concurrentAgentId }),
            ...(idx === 6 ? {} : { legacyAgentId: concurrentLegacyId }),
            name: "ConcurrentBurstBot",
            description: `Attempt #${idx}`,
          },
          tenantAToken,
        ),
      ),
    );

    for (const r of concurrentResults) {
      assert.equal(r.status, 200);
      assert.equal(r.data.agent.id, concurrentAgentId);
      assert.equal(r.data.agent.agentId, concurrentAgentId);
      assert.equal(r.data.agent.legacyAgentId, concurrentLegacyId);
    }

    const listAfterBurst = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(listAfterBurst.status, 200);
    const alphaMatches = (listAfterBurst.data.agents as any[]).filter(
      (a) => a.name === "AlphaCustomIdBot",
    );
    assert.equal(alphaMatches.length, 1, "AlphaCustomIdBot must never be duplicated");
    const burstMatches = (listAfterBurst.data.agents as any[]).filter(
      (a) => a.name === "ConcurrentBurstBot",
    );
    assert.equal(burstMatches.length, 1, "ConcurrentBurstBot must have exactly 1 instance");

    // 2C. Cross-tenant collision protection (Tenant B -> 403 PermissionDenied)
    const tenantBHijackById = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: customAgentId,
        name: "TenantBHijackAttempt",
      },
      tenantBToken,
    );
    assert.equal(
      tenantBHijackById.status,
      403,
      "Tenant B attempting to reuse Tenant A's agentId must receive 403 PermissionDenied",
    );

    const tenantBHijackByLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        legacyAgentId: customLegacyId,
        name: "TenantBLegacyHijackAttempt",
      },
      tenantBToken,
    );
    assert.equal(
      tenantBHijackByLegacy.status,
      403,
      "Tenant B attempting to reuse Tenant A's legacyAgentId must receive 403 PermissionDenied",
    );

    const tenantBHijackRoom = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        agentId: customRoomId,
        name: "TenantBRoomHijack",
        memberAgentIds: [],
      },
      tenantBToken,
    );
    assert.equal(
      tenantBHijackRoom.status,
      403,
      "Tenant B attempting to reuse Tenant A's roomId must receive 403 PermissionDenied",
    );

    // Reverse direction: Tenant B creates its own Bot, Tenant A cannot collide with Tenant B's ID
    const tenantBOwnId = "b2222222-3333-4444-8555-666666666666";
    const tenantBOwnCreate = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: tenantBOwnId,
        legacyAgentId: "tenant-b-legacy-01",
        name: "TenantBOwnBot",
      },
      tenantBToken,
    );
    assert.equal(tenantBOwnCreate.status, 200);
    assert.equal(tenantBOwnCreate.data.agent.id, tenantBOwnId);

    const tenantACollideWithB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        agentId: tenantBOwnId,
        name: "TenantACollideAttempt",
      },
      tenantAToken,
    );
    assert.equal(tenantACollideWithB.status, 403);

    // 2D. Reboot service on same DATA_DIR and confirm legacyAgentId mapping & idempotency survive persistence
    await service!.shutdown();
    service = undefined;

    const rebootCfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
    });
    service = await bootOpenGrokBotService(rebootCfg, {
      userComputerHeartbeatMs: 120,
      watchOptions: { heartbeatIntervalMs: 250 },
    });
    baseUrl = service.listenUrl;
    tenantAToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);

    const postRebootList = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(postRebootList.status, 200);
    const postRebootAlpha = (postRebootList.data.agents as any[]).find((a) => a.id === customAgentId);
    assert.ok(postRebootAlpha);
    assert.equal(postRebootAlpha.legacyAgentId, customLegacyId);

    const postRebootRetry = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        legacyAgentId: customLegacyId,
        name: "AlphaCustomIdBot",
      },
      tenantAToken,
    );
    assert.equal(postRebootRetry.status, 200);
    assert.equal(postRebootRetry.data.agent.id, customAgentId);
  });

  it("Test 3: real unmodified Grok Bot 1.17.0 desktop UI creates 'test1' with 0 'Couldn\\'t create' errors and 0 duplicate Bots after full client restart", async () => {
    // Boot an isolated fresh service instance for the real desktop E2E flow (ZERO pre-created 'test1' bots!)
    const uiDataDir = path.join(tmpRoot, "ui-e2e-data");
    const uiPassword = "v051-ui-pkce-password";
    const uiCfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: uiDataDir,
      ADMIN_LOGIN_PASSWORD: uiPassword,
    });
    const uiService = await bootOpenGrokBotService(uiCfg, {
      userComputerHeartbeatMs: 120,
      watchOptions: { heartbeatIntervalMs: 250 },
    });
    const uiBaseUrl = uiService.listenUrl;

    // Transparently spy on CreateGrokBotTemporalAgent / CreateGrokBotAgent unary handlers so we capture
    // the exact request emitted by the real Grok Bot 1.17.0 desktop client process itself!
    const capturedDesktopCreates: Array<{
      method: string;
      requestedAgentId: string;
      requestedLegacyAgentId: string;
      requestedName: string;
      returnedId: string;
      returnedAgentId: string;
    }> = [];
    const edgeDispatcher = (uiService.httpServer as any).dispatcher as {
      unary: Record<string, (req: any, ctx: any) => Promise<any>>;
    };
    for (const methodKey of [
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
    ]) {
      const origHandler = edgeDispatcher.unary[methodKey];
      assert.equal(typeof origHandler, "function", `Expected unary handler for ${methodKey}`);
      edgeDispatcher.unary[methodKey] = async (req: any, ctx: any) => {
        const res = await origHandler!(req, ctx);
        capturedDesktopCreates.push({
          method: methodKey,
          requestedAgentId: String(req?.agentId ?? ""),
          requestedLegacyAgentId: String(req?.legacyAgentId ?? ""),
          requestedName: String(req?.name ?? ""),
          returnedId: String(res?.agent?.id ?? ""),
          returnedAgentId: String(res?.agent?.agentId ?? ""),
        });
        return res;
      };
    }

    // Strictly use reserved Xvfb range :108..:122
    const displayNum = findFreeDisplay(108, 122);
    assert.ok(displayNum >= 108 && displayNum <= 122, `Display ${displayNum} must be in 108..122`);
    const display = `:${displayNum}`;

    // Keep short /tmp path so Chromium SingletonSocket path stays well below UNIX 104-byte limit
    const clientTmp = fs.mkdtempSync(path.join("/tmp", `v051f1-${displayNum}-`));
    const sharedUserDataDir = path.join(clientTmp, "u");
    const xdgConfigDir = path.join(clientTmp, "cfg");
    const xdgDataDir = path.join(clientTmp, "dat");
    const xdgCacheDir = path.join(clientTmp, "cac");
    fs.mkdirSync(path.dirname(SCREENSHOT_PNG), { recursive: true });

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

    let xvfb: ChildProcess | undefined;
    let grokProc1: ChildProcess | undefined;
    let grokProc2: ChildProcess | undefined;

    const buildDesktopEnv = (): NodeJS.ProcessEnv => ({
      ...process.env,
      TMPDIR: "/tmp",
      PATH: `${binShimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      DISPLAY: display,
      BROWSER: browserHelper,
      XDG_CONFIG_HOME: xdgConfigDir,
      XDG_DATA_HOME: xdgDataDir,
      XDG_CACHE_HOME: xdgCacheDir,
      SAND_ISOLATED_DEPLOYMENT: "1",
      SAND_DEV_AUTH_FLOW: "0",
      SAND_BACKEND_URL: uiBaseUrl,
      SAND_CURSOR_WEBSITE_URL: uiBaseUrl,
      SAND_DISABLE_TELEMETRY: "1",
      SAND_DISABLE_ANALYTICS: "1",
    });

    const waitForVisibleWindow = async (label: string): Promise<string> => {
      let foundWin = "";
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
              foundWin = ids[ids.length - 1]!;
              return true;
            }
          } catch {}
          return false;
        },
        20_000,
        250,
        label,
      );
      try {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", foundWin, "0", "0", "windowsize", foundWin, "1440", "900", "windowactivate", foundWin],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}
      return foundWin;
    };

    try {
      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5_000, 80, "Xvfb socket");

      // =====================================================================
      // Phase 1: Launch real Grok Bot 1.17.0 #1, sign in, and create 'test1' via UI
      // =====================================================================
      const cdpPort1 = await allocateEphemeralPort();
      grokProc1 = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          `--user-data-dir=${sharedUserDataDir}`,
          `--remote-debugging-port=${cdpPort1}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: buildDesktopEnv(),
        },
      );

      let stderr1 = "";
      grokProc1.stderr?.on("data", (chunk: Buffer) => {
        if (stderr1.length < 16_000) stderr1 += chunk.toString("utf8");
      });

      const win1 = await waitForVisibleWindow("Grok Bot 1.17.0 #1 visible X11 window");
      await sleep(2500);

      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs.readFileSync(browserUrlsLog, "utf8").split(/\r?\n/).filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      if (!findOpenedLoginUrl() && uiService.auth.listPendingChallenges().length === 0) {
        const candidateClicks: Array<[number, number]> = [
          [720, 520],
          [720, 560],
          [720, 480],
          [720, 600],
          [720, 640],
          [720, 440],
        ];
        for (const [x, y] of candidateClicks) {
          if (findOpenedLoginUrl() || uiService.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(450);
        }
        if (!findOpenedLoginUrl() && uiService.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || uiService.auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(450);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || uiService.auth.listPendingChallenges().length > 0,
        15_000,
        150,
        `Grok Bot 1.17.0 #1 /loginDeepControl trigger (stderr=${stderr1.slice(0, 300)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await fetch(`${uiBaseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ uuid, challenge, password: uiPassword, action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = uiService.auth.listPendingChallenges()[0]!;
        uiService.auth.approveChallenge(pending.uuid, uiPassword);
      }

      await waitFor(
        () => {
          const reqs = uiService.httpServer.getRecordedRequests();
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
          return hasPoll200 && hasListAgents;
        },
        20_000,
        200,
        "Grok Bot 1.17.0 #1 post-login ListGrokBotAgents hydration",
      );

      // Give React renderer time to finish post-login hydration and EnsureGrokBotDefaultMainAgent
      await sleep(3500);

      // Confirm NO 'test1' exists on server prior to real UI interaction
      const rawBeforeUiCreate = await uiService.host.sandHost.transcript.listAgents();
      assert.equal(
        rawBeforeUiCreate.some((a: any) => a?.name === "test1"),
        false,
        "Server must have 0 'test1' bots prior to UI creation",
      );

      // Focus main Electron window and expand sidebar if collapsed, then click '+' ("New Bot") or trigger Ctrl+N
      try {
        execFileSync("/usr/bin/xdotool", ["windowfocus", "--sync", win1], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      } catch {}

      // Check if CDP is reachable to locate exact '+' ("New Bot") button coordinates on screen
      const newBotBtnRect = await cdpEvalPage<{ x: number; y: number; found: boolean }>(
        cdpPort1,
        `(() => {
          const btn = document.querySelector('[aria-label="New Bot"]');
          if (!btn) return { found: false, x: 0, y: 0 };
          const r = btn.getBoundingClientRect();
          return { found: r.width > 0 && r.height > 0, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`,
      );

      if (newBotBtnRect?.found) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(newBotBtnRect.x), String(newBotBtnRect.y), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } else {
        // Trigger built-in New Bot shortcut QX = Ctrl+N via real X11 keystroke
        execFileSync("/usr/bin/xdotool", ["key", "--window", win1, "ctrl+n"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      }
      await sleep(900);

      // If a menu or dialog opened where the name input is rendered, focus it if needed, then type "test1" + Return via X11
      const inputRect = await cdpEvalPage<{ x: number; y: number; found: boolean; tag: string }>(
        cdpPort1,
        `(() => {
          const inp = Array.from(document.querySelectorAll('input[maxlength="255"], input[type="text"], input:not([type]), textarea'))
            .find((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 40 && r.height > 14;
            });
          if (!inp) return { found: false, x: 0, y: 0, tag: "" };
          const r = inp.getBoundingClientRect();
          return { found: true, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tag: inp.tagName };
        })()`,
      );
      if (inputRect?.found) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(inputRect.x), String(inputRect.y), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
        await sleep(250);
      }

      execFileSync("/usr/bin/xdotool", ["type", "--delay", "60", "test1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(300);
      execFileSync("/usr/bin/xdotool", ["key", "Return"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      // Wait for real Grok Bot 1.17.0 desktop client to emit CreateGrokBotTemporalAgent for 'test1'!
      await waitFor(
        () => capturedDesktopCreates.some((c) => c.requestedName === "test1"),
        15_000,
        150,
        `Real Grok Bot 1.17.0 desktop UI CreateGrokBotTemporalAgent('test1') (captured=${JSON.stringify(capturedDesktopCreates)})`,
      );

      const test1CreateEvents = capturedDesktopCreates.filter((c) => c.requestedName === "test1");
      assert.equal(test1CreateEvents.length, 1, "Desktop UI must emit exactly 1 create call for 'test1'");
      const desktopCreate = test1CreateEvents[0]!;
      assert.ok(
        desktopCreate.requestedAgentId.length > 0,
        "Desktop client must send a non-empty client-generated agentId (clientNonce)",
      );
      assert.equal(
        desktopCreate.returnedId,
        desktopCreate.requestedAgentId,
        "Server returned agent.id must 100% match desktop client's requested agentId",
      );
      assert.equal(
        desktopCreate.returnedAgentId,
        desktopCreate.requestedAgentId,
        "Server returned agent.agentId must 100% match desktop client's requested agentId",
      );

      // Give desktop renderer time to reconcile the HTTP 200 response + WatchGrokBotTranscripts frame
      await sleep(2500);

      // If CDP is available, strictly inspect live DOM to verify 0 "Couldn't create" error banner and 'test1' presence
      const postCreateDomCheck = await cdpEvalPage<{
        hasCouldntCreate: boolean;
        hasCouldnComplete: boolean;
        alertTexts: string[];
        hasTest1: boolean;
      }>(
        cdpPort1,
        `(() => {
          const text = document.body?.innerText ?? "";
          const alerts = Array.from(document.querySelectorAll('[role="alert"]')).map((el) => (el.textContent ?? "").trim()).filter(Boolean);
          return {
            hasCouldntCreate: /Couldn['’]t create/i.test(text),
            hasCouldnComplete: /Couldn['’]t complete this action/i.test(text),
            alertTexts: alerts,
            hasTest1: text.includes("test1"),
          };
        })()`,
      );
      if (postCreateDomCheck) {
        assert.equal(
          postCreateDomCheck.hasCouldntCreate,
          false,
          `Desktop UI must NOT show "Couldn't create" banner (alerts=${JSON.stringify(postCreateDomCheck.alertTexts)})`,
        );
        assert.equal(
          postCreateDomCheck.hasCouldnComplete,
          false,
          `Desktop UI must NOT show "Couldn't complete this action" (alerts=${JSON.stringify(postCreateDomCheck.alertTexts)})`,
        );
        assert.equal(postCreateDomCheck.hasTest1, true, "Desktop UI must display newly created 'test1'");
      }

      const agentsBeforeRestart = await uiService.host.sandHost.transcript.listAgents();
      const test1BeforeRestart = agentsBeforeRestart.filter((a: any) => a?.name === "test1");
      assert.equal(test1BeforeRestart.length, 1, "Exactly 1 'test1' Bot must exist before restart");
      assert.equal(test1BeforeRestart[0].id, desktopCreate.requestedAgentId);

      // =====================================================================
      // Phase 2: Close Grok Bot 1.17.0 #1 and relaunch #2 with IDENTICAL --user-data-dir
      // =====================================================================
      await stopDesktopClientGracefully(grokProc1);
      grokProc1 = undefined;
      for (const lockName of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
        try {
          fs.rmSync(path.join(sharedUserDataDir, lockName), { force: true });
        } catch {}
      }
      await sleep(500);

      const reqOffsetBeforeRestart = uiService.httpServer.getRecordedRequests().length;
      const createCountBeforeRestart = capturedDesktopCreates.length;

      const cdpPort2 = await allocateEphemeralPort();
      grokProc2 = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          `--user-data-dir=${sharedUserDataDir}`,
          `--remote-debugging-port=${cdpPort2}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: buildDesktopEnv(),
        },
      );

      let stderr2 = "";
      grokProc2.stderr?.on("data", (chunk: Buffer) => {
        if (stderr2.length < 16_000) stderr2 += chunk.toString("utf8");
      });

      const win2 = await waitForVisibleWindow("Grok Bot 1.17.0 #2 restarted visible X11 window");

      // Wait for restarted client #2 to re-hydrate ListGrokBotAgents (using stored session in sharedUserDataDir!)
      await waitFor(
        () => {
          const postRestartReqs = uiService.httpServer
            .getRecordedRequests()
            .slice(reqOffsetBeforeRestart);
          return postRestartReqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
        },
        20_000,
        200,
        `Restarted Grok Bot 1.17.0 #2 ListGrokBotAgents hydration (stderr2=${stderr2.slice(0, 300)})`,
      );

      // Wait for WatchGrokBotTranscripts + local roster reconciliation to settle completely
      await sleep(4500);

      const agentsAfterRestart = await uiService.host.sandHost.transcript.listAgents();
      const test1AfterRestart = agentsAfterRestart.filter((a: any) => a?.name === "test1");
      assert.equal(
        agentsAfterRestart.length,
        agentsBeforeRestart.length,
        `Total server Bot count must remain identical across desktop restart (before=${agentsBeforeRestart.length}, after=${agentsAfterRestart.length})`,
      );
      assert.equal(
        test1AfterRestart.length,
        1,
        "Restarting Grok Bot 1.17.0 must NEVER create duplicate 'test1' Bots",
      );
      assert.equal(test1AfterRestart[0].id, desktopCreate.requestedAgentId);
      assert.equal(
        capturedDesktopCreates.length,
        createCountBeforeRestart,
        `Restarted desktop client must emit 0 duplicate CreateGrokBotTemporalAgent calls (captured=${JSON.stringify(capturedDesktopCreates)})`,
      );

      // Ensure sidebar is expanded so the bot list showing single 'test1' is clearly visible in screenshot
      const sidebarToggleRect = await cdpEvalPage<{
        isCollapsed: boolean;
        toggleX: number;
        toggleY: number;
        hasCouldntCreate: boolean;
        test1CountInSidebar: number;
      }>(
        cdpPort2,
        `(() => {
          const expandBtn = document.querySelector('[aria-label="Expand sidebar"], [aria-label="Show sidebar"]');
          let toggleX = 0, toggleY = 0;
          if (expandBtn) {
            const r = expandBtn.getBoundingClientRect();
            toggleX = Math.round(r.left + r.width / 2);
            toggleY = Math.round(r.top + r.height / 2);
          }
          const text = document.body?.innerText ?? "";
          return {
            isCollapsed: Boolean(expandBtn && toggleX > 0),
            toggleX,
            toggleY,
            hasCouldntCreate: /Couldn['’]t create/i.test(text),
            test1CountInSidebar: (text.match(/\\btest1\\b/g) ?? []).length,
          };
        })()`,
      );
      if (sidebarToggleRect?.isCollapsed && sidebarToggleRect.toggleX > 0) {
        try {
          execFileSync("/usr/bin/xdotool", ["windowfocus", win2], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", String(sidebarToggleRect.toggleX), String(sidebarToggleRect.toggleY), "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
          await sleep(1200);
        } catch {}
      }
      if (sidebarToggleRect) {
        assert.equal(sidebarToggleRect.hasCouldntCreate, false);
      }

      // Capture real X11 screenshot of restarted Grok Bot 1.17.0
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
          SCREENSHOT_PNG,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_PNG), true);
      assert.ok(
        fs.statSync(SCREENSHOT_PNG).size > 10_000,
        "Restarted desktop screenshot PNG must be non-trivial (>10KB)",
      );

      const unexpected5xx = uiService.httpServer
        .getRecordedRequests()
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Desktop session hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc1?.pid, "SIGKILL");
      killProcessGroupSafe(grokProc2?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      try {
        await uiService.shutdown();
      } catch {}
      fs.rmSync(clientTmp, { recursive: true, force: true });
    }
  });
});
