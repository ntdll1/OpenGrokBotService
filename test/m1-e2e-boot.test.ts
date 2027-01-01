import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import { ConnectEnvelopeDecoder } from "../src/ogbs/proto/connect-framing.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const SIGNIN_PNG = path.join(REPO_ROOT, "artifacts/screenshots/v0.1.0/m1-t5-grokbot-117-signin.png");
const DESKTOP_PNG = path.join(REPO_ROOT, "artifacts/screenshots/v0.1.0/m1-t5-grokbot-117-desktop.png");
const PALETTE_PNG = path.join(REPO_ROOT, "artifacts/screenshots/v0.1.0/m1-t5-grokbot-117-roster-palette.png");

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs")) as typeof PortedCoreNamespace;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

describe("M1-T5: End-to-End OpenGrokBotService Boot, ConnectRPC Edge & Real Grok Bot 1.17.0 Desktop UI", () => {
  let tmpRoot: string;
  let service: RunningOpenGrokBotService | undefined;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-e2e-"));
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

  it("completes full PKCE Mode-A login, roster/room CRUD, SandAgentDb -> WatchGrokBotTranscripts streaming, and idle streams", async () => {
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "e2e-proto-data"),
      ADMIN_LOGIN_PASSWORD: "m1-secret-password",
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 120,
      watchOptions: { heartbeatIntervalMs: 250 },
    });

    const baseUrl = service.listenUrl;

    // 1. Verify /healthz & Mode A /auth/use-mc-auth-sot
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const sotRes = await fetch(`${baseUrl}/auth/use-mc-auth-sot`);
    assert.equal(sotRes.status, 200);
    assert.deepEqual(await sotRes.json(), { enabled: false });

    // 2. Full PKCE challenge -> /loginDeepControl -> /auth/poll
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
    const uuid = crypto.randomUUID();

    const getLogin = await fetch(
      `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(uuid)}&mode=login&redirectTarget=sand`,
    );
    assert.equal(getLogin.status, 200);

    const pendingPoll = await fetch(
      `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
    );
    assert.equal(pendingPoll.status, 404, "Pending PKCE poll must return 404");

    const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ uuid, challenge, password: "m1-secret-password", action: "approve" }),
    });
    assert.equal(approveRes.status, 200);

    const okPoll = await fetch(
      `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
    );
    assert.equal(okPoll.status, 200);
    const tokens = (await okPoll.json()) as { accessToken: string; refreshToken: string; authId: string };
    assert.ok(tokens.accessToken.length > 20);

    // 3. BootstrapStatsig, GetMe, GetSandAccessStatus, GetGrokBotRuntimeCapabilities
    const statsig = await callConnectJson(baseUrl, "aiserver.v1.AnalyticsService/BootstrapStatsig", {});
    assert.equal(statsig.status, 200);
    const parsedGates = JSON.parse(statsig.data.config);
    assert.equal(parsedGates.feature_gates.sand_transcript_server_tail.value, true);
    assert.equal(parsedGates.feature_gates.sand_grok_main_agent.value, true);

    const me = await callConnectJson(baseUrl, "aiserver.v1.DashboardService/GetMe", {}, tokens.accessToken);
    assert.equal(me.status, 200);
    assert.equal(me.data.authId, tokens.authId);

    const access = await callConnectJson(
      baseUrl,
      "aiserver.v1.DashboardService/GetSandAccessStatus",
      {},
      tokens.accessToken,
    );
    assert.equal(access.status, 200);
    assert.equal(access.data.state, "SAND_ACCESS_STATE_GRANTED");

    const caps = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotRuntimeCapabilities",
      {},
      tokens.accessToken,
    );
    assert.equal(caps.status, 200);
    assert.equal(caps.data.capabilities.temporalCreationEnabled, true);
    assert.equal(caps.data.capabilities.serverRoomsEnabled, true);

    // 4. Open WatchGrokBotTranscripts, WatchSandBoxMigration, and WatchGrokBotUserComputerRequests concurrently
    const watchAbort = new AbortController();
    const watchFrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
    const receivedWatchFrames: any[] = [];

    const watchReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
    const reqBytes = new watchReqType({ includeUnlistedAgents: true }).toBinary();
    const reqFrame = Buffer.alloc(5 + reqBytes.byteLength);
    reqFrame[0] = 0x00;
    reqFrame.writeUInt32BE(reqBytes.byteLength, 1);
    reqFrame.set(reqBytes, 5);

    const watchStreamRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${tokens.accessToken}`,
      },
      body: reqFrame,
      signal: watchAbort.signal,
    });
    assert.equal(watchStreamRes.status, 200);

    const watchReaderTask = (async () => {
      const decoder = new ConnectEnvelopeDecoder();
      const reader = watchStreamRes.body!.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const env of await decoder.push(value)) {
            if ((env.flags & 0x02) === 0) {
              receivedWatchFrames.push(watchFrameType.fromBinary(env.data));
            }
          }
        }
      } catch {
        // Expected on watchAbort.abort()
      }
    })();

    // Open WatchSandBoxMigration & WatchGrokBotUserComputerRequests
    const emptyFrame = Buffer.alloc(5);
    const migRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchSandBoxMigration`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${tokens.accessToken}`,
      },
      body: emptyFrame,
      signal: watchAbort.signal,
    });
    assert.equal(migRes.status, 200, "WatchSandBoxMigration must flush HTTP 200 immediately");

    const ucFrames: any[] = [];
    const ucFrameType = lookupMessageType("aiserver.v1.WatchGrokBotUserComputerRequestsEvent")!;
    const ucRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotUserComputerRequests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${tokens.accessToken}`,
      },
      body: emptyFrame,
      signal: watchAbort.signal,
    });
    assert.equal(ucRes.status, 200);
    const ucReaderTask = (async () => {
      const dec = new ConnectEnvelopeDecoder();
      const r = ucRes.body!.getReader();
      try {
        while (true) {
          const { done, value } = await r.read();
          if (done) break;
          for (const env of await dec.push(value)) {
            if ((env.flags & 0x02) === 0) {
              ucFrames.push(ucFrameType.fromBinary(env.data));
            }
          }
        }
      } catch {}
    })();

    await waitFor(
      () =>
        receivedWatchFrames.some((f) => f.frame?.case === "connected") &&
        ucFrames.some((f) => f.event?.case === "connected"),
      5000,
      30,
      "initial Watch & UserComputer connected frames",
    );

    // 5. Create temporal agents & multi-bot room via ConnectRPC, verify rosterChanged frames
    const createdA = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Atlas Architect", description: "Distributed systems architect" },
      tokens.accessToken,
    );
    assert.equal(createdA.status, 200);
    const agentAId = createdA.data.agent.id as string;
    assert.equal(createdA.data.agent.harness, "temporal");
    assert.equal(createdA.data.agent.kind, "GROK_BOT_AGENT_KIND_AGENT");
    assert.equal(createdA.data.agent.viewerAccess, "GROK_BOT_AGENT_VIEWER_ACCESS_DIRECT");
    assert.deepEqual(createdA.data.agent.memberAgentIds ?? [], []);
    assert.deepEqual(createdA.data.agent.people ?? [], []);
    assert.deepEqual(createdA.data.agent.seatedBots ?? [], []);
    assert.equal(createdA.data.agent.ownerDisplayName, undefined);
    assert.equal(createdA.data.agent.avatarVersion, undefined);
    assert.equal(createdA.data.agent.sharedWithOthers, false);

    const createdB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Nova Reviewer", description: "Security and binary auditor" },
      tokens.accessToken,
    );
    assert.equal(createdB.status, 200);
    const agentBId = createdB.data.agent.id as string;

    const createdRoom = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "Core Engineering Room",
        description: "Multi-bot architecture sync",
        memberAgentIds: [agentAId, agentBId],
      },
      tokens.accessToken,
    );
    assert.equal(createdRoom.status, 200);
    const roomId = createdRoom.data.agent.id as string;
    assert.equal(createdRoom.data.agent.kind, "GROK_BOT_AGENT_KIND_ROOM");
    assert.equal(createdRoom.data.agent.viewerAccess, "GROK_BOT_AGENT_VIEWER_ACCESS_GROUP");
    assert.deepEqual(createdRoom.data.agent.memberAgentIds, [agentAId, agentBId]);
    assert.equal((createdRoom.data.agent.seatedBots ?? []).length, 2);
    assert.equal((createdRoom.data.agent.people ?? []).length, 1);

    await waitFor(
      () => receivedWatchFrames.filter((f) => f.frame?.case === "rosterChanged").length >= 3,
      5000,
      30,
      "3 rosterChanged frames on WatchGrokBotTranscripts",
    );

    // 6. Write entry to SandAgentDb and verify end-to-end TranscriptEntryPublisher -> LedgerDb -> WatchHub + List
    const sessionStore = service.host.extensions.api(portedCore.HostExtensions.Session).store;
    await sessionStore.withAgentDb(agentAId, async (db: PortedCoreNamespace.SandAgentDb) => {
      db.appendTranscriptEntry({
        kind: "message",
        id: "m1-welcome-1",
        role: "assistant",
        content: "Atlas Architect online on self-hosted OpenGrokBotService v0.1.0.",
        timestampMs: Date.now(),
      });
    });

    await waitFor(
      () => {
        const listed = service!.ledgerDb.listTranscriptEntries({ agentId: agentAId, limit: 10 });
        return listed.entries.some((e) => e.entryId === "m1-welcome-1");
      },
      5000,
      30,
      "SandAgentDb -> TranscriptEntryPublisher -> ServerTranscriptLedgerDb commit",
    );

    const listRpc = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId: agentAId, limit: 20 },
      tokens.accessToken,
    );
    assert.equal(listRpc.status, 200);
    assert.equal(listRpc.data.updatedSeqLocked, true);
    assert.ok(listRpc.data.entries.some((e: any) => e.entryId === "m1-welcome-1"));

    // 7. Verify M1 EnsureSandBox / GetSandBoxRunState offline response & Pruned Read-Only {} fallback
    const sb = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureSandBox",
      {},
      tokens.accessToken,
    );
    assert.equal(sb.status, 200);
    assert.equal(sb.data.vncDisabled, true);
    assert.equal(sb.data.runState, "SAND_BOX_RUN_STATE_ABSENT");

    const pruned = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotThirdPartyConnections",
      {},
      tokens.accessToken,
    );
    assert.equal(pruned.status, 200);

    const unauthPruned = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotFutureUnknownPrunedMethod",
      {},
    );
    assert.equal(unauthPruned.status, 401);

    // 8. Verify /blobs/<key> rejects unauthenticated access (401) and accepts HMAC presigned & Bearer requests
    const unauthBlobPut = await fetch(`${baseUrl}/blobs/m1-test-blob.bin`, {
      method: "PUT",
      body: "unauth-payload",
    });
    assert.equal(unauthBlobPut.status, 401);

    const presignedPutUrl = service.httpServer.signBlobPresignedUrl("m1-test-blob.bin", "PUT");
    const signedPut = await fetch(presignedPutUrl, { method: "PUT", body: "verified-blob-bytes" });
    assert.equal(signedPut.status, 200);

    const unauthBlobGet = await fetch(`${baseUrl}/blobs/m1-test-blob.bin`);
    assert.equal(unauthBlobGet.status, 401);

    const presignedGetUrl = service.httpServer.signBlobPresignedUrl("m1-test-blob.bin", "GET");
    const signedGet = await fetch(presignedGetUrl);
    assert.equal(signedGet.status, 200);
    assert.equal(await signedGet.text(), "verified-blob-bytes");

    watchAbort.abort();
    await Promise.allSettled([watchReaderTask, ucReaderTask]);
    await service.shutdown();
    service = undefined;
  });

  it("launches unmodified Grok Bot 1.17.0 desktop app on isolated Xvfb, completes real PKCE login, and captures clean UI screenshots", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected unpacked Grok Bot 1.17.0 at ${GROK_BOT_BIN}`);

    const uiDataDir = path.join(tmpRoot, "desktop-ui-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: uiDataDir,
      ADMIN_LOGIN_PASSWORD: "desktop-pkce-pass",
    });

    service = await bootOpenGrokBotService(cfg);
    const baseUrl = service.listenUrl;

    // Seed realistic temporal agents, multi-bot room, and transcript conversation so the logged-in desktop UI renders rich real state
    const sessionStore = service.host.extensions.api(portedCore.HostExtensions.Session).store;
    const bot1 = await service.host.sandHost.transcript.createAgent(
      {
        name: "Atlas Architect",
        description: "Self-hosted OpenGrokBotService v0.1.0 Architecture Bot",
        avatarColor: "#3b82f6",
      },
      "user",
      { harness: "temporal", isIntroductionSuppressed: true, isKickstartRequested: false },
    );
    const bot1Id = String(bot1.agent.id);

    const bot2 = await service.host.sandHost.transcript.createAgent(
      {
        name: "Nova Security",
        description: "Binary protocol & sandbox isolation auditor",
        avatarColor: "#10b981",
      },
      "user",
      { harness: "temporal", isIntroductionSuppressed: true, isKickstartRequested: false },
    );
    const bot2Id = String(bot2.agent.id);

    const room = await (service.host.sandHost.transcript as any).createGroup({
      name: "Core Engineering Room",
      description: "Multi-bot @mention collaboration channel",
      memberIds: [bot1Id, bot2Id],
    });
    const roomId = String(room.agent.id);

    // Pin all seeded agents/room so sidebar & default mainAgent selection hydrate immediately
    const ownerToken = (() => {
      const v = crypto.randomBytes(32).toString("base64url");
      const c = crypto.createHash("sha256").update(v, "utf8").digest("base64url");
      const u = crypto.randomUUID();
      return { v, c, u };
    })();
    await fetch(`${baseUrl}/loginDeepControl?challenge=${ownerToken.c}&uuid=${ownerToken.u}&mode=login&redirectTarget=sand`);
    await fetch(`${baseUrl}/loginDeepControl`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ uuid: ownerToken.u, challenge: ownerToken.c, password: "desktop-pkce-pass", action: "approve" }),
    });
    const seedPoll = await (await fetch(`${baseUrl}/auth/poll?uuid=${ownerToken.u}&verifier=${ownerToken.v}`)).json() as { accessToken: string };
    await callConnectJson(baseUrl, "aiserver.v1.GrokBotService/SetGrokBotMainAgent", { agentId: bot1Id }, seedPoll.accessToken);
    await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
      { pinnedAgents: { agentIds: [bot1Id, bot2Id, roomId] }, hasSeenOnboarding: true },
      seedPoll.accessToken,
    );

    const now = Date.now();
    await sessionStore.withAgentDb(bot1Id, async (db: PortedCoreNamespace.SandAgentDb) => {
      db.appendTranscriptEntries([
        {
          kind: "message",
          id: "ui-msg-user-1",
          role: "user",
          content: "Verify OpenGrokBotService v0.1.0 isolated control-plane status and WatchGrokBotTranscripts stream.",
          timestampMs: now - 4000,
        },
        {
          kind: "send-message",
          id: "ui-msg-bot-2",
          timestampMs: now - 2000,
          message: {
            type: "text",
            content:
              "OpenGrokBotService v0.1.0 is online! PKCE Mode-A session active, all 55 HostExtensions booted offline (0 vendor cloud traffic), and WatchGrokBotTranscripts + local-exec-daemon idle streams are connected.",
          },
        },
      ]);
    });

    await sessionStore.withAgentDb(roomId, async (db: PortedCoreNamespace.SandAgentDb) => {
      db.appendTranscriptEntry({
        kind: "message",
        id: "ui-room-msg-1",
        role: "user",
        content: "@Atlas Architect @Nova Security milestone v0.1.0 room ready.",
        timestampMs: now - 1000,
      });
    });

    await waitFor(
      () => service!.ledgerDb.listTranscriptEntries({ agentId: bot1Id }).entries.length >= 2,
      5000,
      50,
      "seeded welcome entries published to ServerTranscriptLedgerDb",
    );

    // Start isolated Xvfb >= :108 (never touching active host displays)
    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(path.join(os.tmpdir(), `ogbs-grok117-${displayNum}-`));
    fs.mkdirSync(path.dirname(DESKTOP_PNG), { recursive: true });

    const browserUrlsLog = path.join(clientTmp, "browser-urls.log");
    const browserHelper = path.join(clientTmp, "capture-browser.sh");
    fs.writeFileSync(
      browserHelper,
      `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );
    // Also place an `xdg-open` shim first in PATH inside clientTmp/bin so Electron shell.openExternal always hits our capture script
    const binShimDir = path.join(clientTmp, "bin");
    fs.mkdirSync(binShimDir, { recursive: true });
    fs.writeFileSync(
      path.join(binShimDir, "xdg-open"),
      `#!/usr/bin/env bash\necho "$@" >> "${browserUrlsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });

      await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5000, 80, "Xvfb socket");

      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          `--user-data-dir=${path.join(clientTmp, "userdata")}`,
          "--window-size=1440,900",
          "--window-position=0,0",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            PATH: `${binShimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            DISPLAY: display,
            BROWSER: browserHelper,
            XDG_CONFIG_HOME: path.join(clientTmp, "xdg-config"),
            XDG_DATA_HOME: path.join(clientTmp, "xdg-data"),
            XDG_CACHE_HOME: path.join(clientTmp, "xdg-cache"),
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

      // Wait for Grok Bot window to appear on our isolated Xvfb display and resize it to 1440x900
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
        20_000,
        250,
        "Grok Bot 1.17.0 visible X11 window",
      );

      try {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", winId, "0", "0", "windowsize", winId, "1440", "900", "windowactivate", winId],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {}

      await sleep(3000);

      // Capture pre-login welcome / sign-in UI screenshot
      execFileSync(
        "/usr/bin/ffmpeg",
        ["-y", "-loglevel", "error", "-f", "x11grab", "-video_size", "1440x900", "-i", display, "-frames:v", "1", SIGNIN_PNG],
        { stdio: "inherit" },
      );

      // Helper to extract any /loginDeepControl URL opened by Grok Bot via xdg-open / BROWSER
      const findOpenedLoginUrl = (): string | undefined => {
        if (!fs.existsSync(browserUrlsLog)) return undefined;
        const lines = fs.readFileSync(browserUrlsLog, "utf8").split(/\r?\n/).filter(Boolean);
        return lines.find((l) => l.includes("/loginDeepControl"));
      };

      // If Grok Bot is waiting for a click on "Sign in" button on the welcome screen, click or press Enter/Tab+Enter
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
          await sleep(450);
        }
        // Also try keyboard Tab / Return navigation if button lies at another vertical offset
        if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"], ["space"]]) {
            if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(500);
          }
        }
      }

      // Wait for either BROWSER shim to capture /loginDeepControl URL or pending challenge registration
      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
        15_000,
        150,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 300)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        // Simulate user opening the exact URL in browser (registers pending challenge) and submitting password
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const uuid = u.searchParams.get("uuid")!;
        const challenge = u.searchParams.get("challenge")!;
        const approve = await fetch(`${baseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ uuid, challenge, password: "desktop-pkce-pass", action: "approve" }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, "desktop-pkce-pass");
      }

      // Wait for real Grok Bot 1.17.0 client to complete /auth/poll (200), ListGrokBotAgents, and WatchGrokBotTranscripts!
      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests();
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
          return hasPoll200 && hasListAgents;
        },
        20_000,
        200,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      // Give React renderer time to hydrate WatchGrokBotTranscripts, agents sidebar, and seeded conversation messages
      await sleep(3000);

      // Re-ensure window fills 1440x900 cleanly, expand the left sidebar rail, and select Atlas Architect conversation
      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          try {
            execFileSync(
              "/usr/bin/xdotool",
              ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(400);
          // Focus Electron window on raw Xvfb, click top Bot avatar (31, 96), and click sidebar expand toggle (31, 696)
          try {
            execFileSync("/usr/bin/xdotool", ["windowfocus", mainWin], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", "31", "96", "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(1200);
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", "31", "696", "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(1500);
        }
      } catch {}

      execFileSync(
        "/usr/bin/ffmpeg",
        ["-y", "-loglevel", "error", "-f", "x11grab", "-video_size", "1440x900", "-i", display, "-frames:v", "1", DESKTOP_PNG],
        { stdio: "inherit" },
      );

      // Also open the Bots & Rooms command palette (`Ctrl+K` / search button) and capture roster palette screenshot
      try {
        execFileSync("/usr/bin/xdotool", ["key", "ctrl+k"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
        await sleep(1000);
        execFileSync(
          "/usr/bin/ffmpeg",
          ["-y", "-loglevel", "error", "-f", "x11grab", "-video_size", "1440x900", "-i", display, "-frames:v", "1", PALETTE_PNG],
          { stdio: "inherit" },
        );
      } catch {}

      assert.equal(fs.existsSync(DESKTOP_PNG), true);
      assert.ok(fs.statSync(DESKTOP_PNG).size > 15_000, "Desktop screenshot PNG must be non-trivial (>15KB)");

      // Inspect recorded HTTP trace for any unexpected 5xx / 501 responses during real desktop boot!
      const unexpectedErrors = service.httpServer
        .getRecordedRequests()
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpectedErrors,
        [],
        `Real Grok Bot 1.17.0 desktop client hit unexpected 5xx/501 RPCs: ${JSON.stringify(unexpectedErrors)}`,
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
