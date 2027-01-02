import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { parseImageDimensionsFromBytes } from "../src/ogbs/acp/acp-sand-runner.ts";
import { createDetachedSandContext } from "../src/ogbs/box/remote-worker-sand-box.ts";
import { WorkerPoolRegistry } from "../src/ogbs/box/worker-pool-registry.ts";
import { OGBS_VERSION, loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { BoxVncGatewayProxy } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  encodeConnectEnvelopeFrame,
} from "../src/ogbs/proto/connect-framing.ts";

const ADMIN_PASSWORD = "v051-parity-test-password";
const JWT_SECRET = "v051-parity-jwt-secret-key-2027-verified";
const WORKER_ID = "worker-parity-alpha";

function mintTenantJwt(jwtSecret: string, userId: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      userId,
      sub: `github|tenant_${userId}`,
      auth_id: `github|tenant_${userId}`,
      email: `tenant${userId}@ogbs.local`,
      iat: nowSec,
      exp: nowSec + 3600,
    }),
    "utf8",
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${header}.${payload}`, "utf8")
    .digest("base64url");
  return `${header}.${payload}.${sig}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 25,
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

async function callConnectJson(
  baseUrl: string,
  procedurePath: string,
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
  const res = await fetch(`${baseUrl}/${procedurePath}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = null;
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data };
}

function decodeTranscriptEntryBodies(entries: readonly any[]): any[] {
  return [...entries]
    .map((e) => {
      const rawJson =
        typeof e?.body === "string"
          ? Buffer.from(e.body, "base64").toString("utf8")
          : typeof e?.jsonBytes === "string"
            ? Buffer.from(e.jsonBytes, "base64").toString("utf8")
            : typeof e?.json_bytes === "string"
              ? Buffer.from(e.json_bytes, "base64").toString("utf8")
              : "";
      return {
        entryId: e?.entryId ?? e?.entry_id,
        seq: Number(e?.seq ?? 0),
        updatedSeq: Number(e?.updatedSeq ?? e?.updated_seq ?? 0),
        body: rawJson ? JSON.parse(rawJson) : null,
      };
    })
    .sort((a, b) => a.seq - b.seq);
}

function buildMinimalWebpVp8Header(width: number, height: number): Buffer {
  // RIFF (4) + size (4) + WEBP (4) + 'VP8 ' (4) + chunkSize (4) + frameTag (3) + sync (3: 9d 01 2a) + w (2) + h (2)
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x10;
  buf[21] = 0x00;
  buf[22] = 0x00;
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function buildMinimalWebpVp8LHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  const packed = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
  buf.writeUInt32LE(packed, 21);
  return buf;
}

function buildMinimalWebpVp8XHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >>> 8) & 0xff;
  buf[26] = (wMinus1 >>> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >>> 8) & 0xff;
  buf[29] = (hMinus1 >>> 16) & 0xff;
  return buf;
}

function buildMinimalPngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("v0.5.1 Official Grok Bot 1.17.0 1:1 Ground-Truth Parity Suite", () => {
  let tmpDir = "";
  let mockPingServer: http.Server | undefined;
  let mockPingPort = 0;
  let service: RunningOpenGrokBotService | undefined;
  let workerPool: WorkerPoolRegistry | undefined;
  let ownerToken = "";
  let tenantBToken = "";

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-parity-"));

    // Lightweight loopback Ping responder for `:1337` `ControlService/Ping` probes
    mockPingServer = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, {
        "Content-Type": "application/proto",
        "Content-Length": "0",
      });
      res.end();
    });
    await new Promise<void>((resolve) =>
      mockPingServer!.listen(0, "127.0.0.1", () => resolve()),
    );
    mockPingPort = (mockPingServer.address() as AddressInfo).port;

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpDir, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      SANDBOX_ENABLED: "true",
    });

    workerPool = new WorkerPoolRegistry(cfg, {
      inMemory: true,
      isolationMode: "shared",
      workers: [
        {
          workerId: WORKER_ID,
          host: "127.0.0.1",
          execPort: mockPingPort,
          windowRouterPort: mockPingPort,
          gatewayPort: 65534, // Intentionally non-listening to prove 100% in-process gateway authority
          vncPort: mockPingPort,
          forkVncPort: mockPingPort,
          execToken: "mock-exec-token",
        },
      ],
    });

    service = await bootOpenGrokBotService(cfg, {
      workerPool,
      watchOptions: { heartbeatIntervalMs: 15_000 },
      hostOptions: { transcriptPublishDebounceMs: 10 },
      memorySynthesisDebounceMs: 60_000,
      routinesSchedulerTickMs: 60_000,
      foreverBoxOptions: {
        remoteBoxOptions: {
          bootstrapBrowserDriver: false,
          maxWindows: 3, // Primary :1 + Fork slots :2 and :3 (proves slot reclamation on DeleteGrokBotAgent!)
          pingBox: (async () => true) as any,
          pingBoxClassified: (async () => ({ outcome: "ok" })) as any,
          runStartWindow: (async () => {}) as any,
          runStopWindow: (async () => {}) as any,
          runWindowOwnerCheck: (async () => true) as any,
        } as any,
      },
    });

    ownerToken = mintTenantJwt(service.config.jwtSecret, 1);
    tenantBToken = mintTenantJwt(service.config.jwtSecret, 202);
  });

  after(async () => {
    if (service) {
      await service.shutdown();
      service = undefined;
    }
    workerPool?.close();
    if (mockPingServer) {
      await new Promise<void>((resolve) => mockPingServer!.close(() => resolve()));
      mockPingServer = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1. boots v0.5.1 with default in-process BoxVncGatewayProxy mounted automatically in src/ogbs/index.ts", async () => {
    assert.ok(service);
    assert.equal(OGBS_VERSION, "0.5.1");

    const healthRes = await fetch(`${service.listenUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      sandboxEnabled: boolean;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.version, "0.5.1");
    assert.equal(healthJson.sandboxEnabled, true);

    const boxProxy = service.httpServer.getBoxProxy();
    assert.ok(boxProxy instanceof BoxVncGatewayProxy);
    assert.ok(
      boxProxy.getInProcessGateway() !== undefined,
      "bootOpenGrokBotService must wire host into BoxVncGatewayProxy out of the box",
    );
  });

  it("2. seeds default Main Bot with tbs0 welcome + tbs1 5-option onboarding widget & pins ONLY initial Main Bot", async () => {
    assert.ok(service);
    const baseUrl = service.listenUrl;

    // Before waking any sandbox window, GetSandBoxRunState must be read-only HIBERNATED with egressTunnelOwnership: true
    const preRunState = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetSandBoxRunState",
      {},
      ownerToken,
    );
    assert.equal(preRunState.status, 200);
    assert.ok(
      preRunState.data.state === "SAND_BOX_RUN_STATE_HIBERNATED" || preRunState.data.state === 2,
      `Expected HIBERNATED before wake, got ${JSON.stringify(preRunState.data)}`,
    );
    assert.equal(preRunState.data.egressTunnelOwnership, true);
    assert.equal(
      preRunState.data.image?.staticSnapshotPath,
      "sand-box-ce96f237fcb2-amd64.block_v1",
    );
    assert.equal(
      workerPool!.listLeases({ userId: 1 }).length,
      0,
      "Read-only GetSandBoxRunState must not allocate worker leases",
    );

    const ensureMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      ownerToken,
    );
    assert.equal(ensureMain.status, 200);
    const mainAgentId = String(ensureMain.data.agentId ?? "");
    assert.ok(mainAgentId.length > 0);
    assert.ok(
      ensureMain.data.outcome === "OUTCOME_CREATED" ||
        ensureMain.data.outcome === "ENSURE_MAIN_OUTCOME_CREATED" ||
        ensureMain.data.outcome === 1,
    );

    const runtimeSettings = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      ownerToken,
    );
    assert.equal(runtimeSettings.status, 200);
    assert.equal(runtimeSettings.data.settings?.mainAgentId, mainAgentId);
    assert.deepEqual(runtimeSettings.data.settings?.pinnedAgents?.agentIds, [mainAgentId]);

    const listEntries = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId: mainAgentId, limit: 20 },
      ownerToken,
    );
    assert.equal(listEntries.status, 200);
    const decoded = decodeTranscriptEntryBodies(listEntries.data.entries ?? []);
    assert.equal(decoded.length, 2);

    assert.equal(decoded[0]!.entryId, "tbs0");
    assert.equal(decoded[0]!.seq, 1);
    assert.equal(decoded[0]!.body?.kind, "send-message");
    assert.equal(decoded[0]!.body?.message?.type, "text");
    assert.equal(
      decoded[0]!.body?.message?.content,
      "Hi! I'm Grok Bot. Glad to be on your team! Let's figure out how I can be most useful to you.",
    );

    assert.equal(decoded[1]!.entryId, "tbs1");
    assert.equal(decoded[1]!.seq, 2);
    assert.equal(decoded[1]!.body?.kind, "send-message");
    assert.equal(decoded[1]!.body?.message?.type, "widget");
    assert.equal(
      decoded[1]!.body?.message?.widget?.prompt,
      "What would you like me to help with most?",
    );
    assert.equal(decoded[1]!.body?.message?.widget?.allowCustom, true);
    assert.deepEqual(decoded[1]!.body?.message?.widget?.options, [
      { label: "Email and messages", value: "Help me stay on top of my email and messages" },
      { label: "Calendar and scheduling", value: "Help me manage my calendar and scheduling" },
      { label: "Research and writing", value: "Help me with research and writing" },
      { label: "Shopping, travel and errands", value: "Help me with shopping, travel and errands" },
      { label: "Keeping up with X", value: "Help me keep up with X: news, accounts and posts" },
    ]);
  });

  it("3. honors kickstartRequested: true with async tbs0 greeting, enforces empty title zero-pollution, autoReview, draftingDisabled, and slackConnections", async () => {
    assert.ok(service);
    const baseUrl = service.listenUrl;

    // Open binary WatchGrokBotTranscripts stream with includeUnlistedAgents: true to capture live kickstart push
    const reqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
    const frameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
    const watchAbort = new AbortController();
    const receivedFrames: any[] = [];

    const watchRes = await fetch(
      `${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${ownerToken}`,
        },
        body: Buffer.from(
          encodeConnectEnvelopeFrame(
            0,
            new reqType({
              cursors: [],
              includeUnlistedAgents: true,
            } as any).toBinary(),
          ),
        ),
        signal: watchAbort.signal,
      },
    );
    assert.equal(watchRes.status, 200);
    const reader = watchRes.body!.getReader();
    const decoder = new ConnectEnvelopeDecoder(8 * 1024 * 1024);
    const pumpPromise = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const env of decoder.push(value)) {
            if ((env.flags & CONNECT_FLAG_END_STREAM) === 0) {
              receivedFrames.push(frameType.fromBinary(env.data));
            }
          }
        }
      } catch {
        // Stream aborted on cleanup
      }
    })();

    try {
      const clientNonce = crypto.randomUUID();
      const created = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          agentId: clientNonce,
          name: "ops-assistant",
          description: "",
          avatarShape: "tablet",
          avatarColor: "green",
          kickstartRequested: true,
          introductionSuppressed: false,
        },
        ownerToken,
      );
      assert.equal(created.status, 200);
      assert.equal(created.data.agent?.agentId, clientNonce);
      assert.equal(created.data.agent?.legacyAgentId, clientNonce);
      assert.equal(created.data.agent?.name, "ops-assistant");
      assert.equal(
        created.data.agent?.title ?? "",
        "",
        "GrokBotAgent.title must never be polluted with agent.name",
      );
      assert.equal(Boolean(created.data.agent?.draftingDisabled), false);
      assert.deepEqual(created.data.agent?.autoReview ?? {}, {});

      // Wait for async kickstart tbs0 to land in ledger & broadcast over WatchGrokBotTranscripts
      await waitFor(
        async () => {
          const entries = service!.ledgerDb.listTranscriptEntries({
            agentId: clientNonce,
            sessionId: "",
            limit: 10,
          }).entries;
          return (
            entries.length === 1 &&
            !service!.watchHub.getAgentLiveState(clientNonce)?.isRunning
          );
        },
        5_000,
        20,
        "async kickstart tbs0 greeting & live state settle",
      );

      const listKickstart = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        { agentId: clientNonce, limit: 10 },
        ownerToken,
      );
      assert.equal(listKickstart.status, 200);
      const ksEntries = decodeTranscriptEntryBodies(listKickstart.data.entries ?? []);
      assert.equal(ksEntries.length, 1);
      assert.equal(ksEntries[0]!.entryId, "tbs0");
      assert.equal(ksEntries[0]!.seq, 1);
      assert.equal(ksEntries[0]!.body?.kind, "send-message");
      assert.equal(ksEntries[0]!.body?.message?.type, "text");
      assert.equal(
        ksEntries[0]!.body?.message?.content,
        "Hey! What would you like to use me for?",
      );

      const clientState = service.ledgerDb.getAgentClientState(clientNonce, 1);
      assert.ok(clientState);
      assert.equal(clientState.unreadCount, 1);
      assert.equal(clientState.lastMessagePreview, "Hey! What would you like to use me for?");

      await waitFor(
        () =>
          receivedFrames.some(
            (f) =>
              f?.frame?.case === "rows" &&
              f.frame.value?.agentId === clientNonce &&
              (f.frame.value?.entries ?? []).some((e: any) => e.entryId === "tbs0"),
          ),
        4_000,
        20,
        "WatchGrokBotTranscripts rows frame for tbs0",
      );

      // Idempotent retry of CreateGrokBotTemporalAgent with same agentId + kickstartRequested: true must NOT duplicate tbs0
      const retryCreated = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          agentId: clientNonce,
          name: "ops-assistant",
          kickstartRequested: true,
          introductionSuppressed: false,
        },
        ownerToken,
      );
      assert.equal(retryCreated.status, 200);
      await sleep(60);
      assert.equal(
        service.ledgerDb.listTranscriptEntries({ agentId: clientNonce, sessionId: "", limit: 10 })
          .entries.length,
        1,
      );

      // Programmatic CreateGrokBotTemporalAgent without kickstartRequested stays silent (0 entries)
      const silentId = crypto.randomUUID();
      const silentCreated = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { agentId: silentId, name: "silent-worker" },
        ownerToken,
      );
      assert.equal(silentCreated.status, 200);
      assert.equal(silentCreated.data.agent?.title ?? "", "");
      await sleep(60);
      assert.equal(
        service.ledgerDb.listTranscriptEntries({ agentId: silentId, sessionId: "", limit: 10 })
          .entries.length,
        0,
      );

      // Verify ListGrokBotAgents populates slackConnections, autoReview, draftingDisabled, and empty title
      const listAgentsRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        ownerToken,
      );
      assert.equal(listAgentsRes.status, 200);
      const opsRow = (listAgentsRes.data.agents ?? []).find(
        (a: any) => a.agentId === clientNonce,
      );
      assert.ok(opsRow);
      assert.equal(opsRow.title ?? "", "");
      assert.deepEqual(opsRow.autoReview ?? {}, {});
      const slackEntry = (listAgentsRes.data.slackConnections ?? []).find(
        (s: any) => s.agentId === clientNonce,
      );
      assert.ok(slackEntry, "Expected slackConnections entry for non-room agent");
      assert.equal(
        slackEntry.installUrl,
        `/api/v2/grok-bot/slack/agents/${clientNonce}/install`,
      );
      assert.equal(Boolean(slackEntry.pendingAdminApproval), false);
    } finally {
      watchAbort.abort();
      await pumpPromise;
    }
  });

  it("4. enforces getForeverBoxStatus absent -> running (fork-only windows), live /events SSE push on computerUse & DeleteGrokBotAgent window slot reclamation", async () => {
    assert.ok(service);
    assert.ok(service.routingSandBox);
    const baseUrl = service.listenUrl;

    const botA = crypto.randomUUID();
    const botB = crypto.randomUUID();
    for (const [id, name] of [
      [botA, "cua-bot-a"],
      [botB, "cua-bot-b"],
    ] as const) {
      const res = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { agentId: id, name },
        ownerToken,
      );
      assert.equal(res.status, 200);
    }

    // Cross-tenant read-only GetSandBoxRunState anti-hijack check -> 403
    const crossRunState = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetSandBoxRunState",
      { teamBotAgentId: botA },
      tenantBToken,
    );
    assert.equal(crossRunState.status, 403);

    // Owner GetSandBoxRunState for unwoken botA -> HIBERNATED + egressTunnelOwnership: true
    const botAPreRunState = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetSandBoxRunState",
      { teamBotAgentId: botA },
      ownerToken,
    );
    assert.equal(botAPreRunState.status, 200);
    assert.ok(
      botAPreRunState.data.state === "SAND_BOX_RUN_STATE_HIBERNATED" ||
        botAPreRunState.data.state === 2,
    );
    assert.equal(botAPreRunState.data.egressTunnelOwnership, true);

    // Mint gateway credentials via EnsureSandBox? Wait — test gateway with worker lease token directly so we observe botA/botB GetSandBoxRunState transition cleanly!
    const endpoints = workerPool!.buildEnsureSandBoxEndpoints({
      userId: 1,
      publicBaseUrl: baseUrl,
    });
    const gatewayUrl = endpoints.gatewayUrl;
    const gwHeaders = {
      "Content-Type": "application/json",
      "x-anyrun-network-token": endpoints.networkToken,
    };

    // Before waking: getForeverBoxStatus({ id: botA }) MUST return 1:1 official absent (Asleep)
    const preStatusA = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
      method: "POST",
      headers: gwHeaders,
      body: JSON.stringify({ id: botA }),
    });
    assert.equal(preStatusA.status, 200);
    assert.deepEqual(await preStatusA.json(), {
      agentId: botA,
      state: "absent",
      vncUrl: null,
      imageUpdateAvailable: false,
      handoff: null,
      hostVersion: "1893b61",
      hostUpdateAvailable: false,
    });

    // Open live SSE /events stream subscribed to forever-box
    const sseAbort = new AbortController();
    const sseEvents: Array<{ channel: string; payload: any }> = [];
    const sseRes = await fetch(`${gatewayUrl}/events?channels=forever-box`, {
      headers: { "x-anyrun-network-token": endpoints.networkToken },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const textDecoder = new TextDecoder();
    let sseBuf = "";
    const ssePump = (async () => {
      try {
        while (true) {
          const { done, value } = await sseReader.read();
          if (done) break;
          sseBuf += textDecoder.decode(value, { stream: true });
          let sepIdx: number;
          while ((sepIdx = sseBuf.indexOf("\n\n")) >= 0) {
            const block = sseBuf.slice(0, sepIdx);
            sseBuf = sseBuf.slice(sepIdx + 2);
            for (const line of block.split("\n")) {
              if (line.startsWith("data:")) {
                sseEvents.push(JSON.parse(line.slice(5).trim()));
              }
            }
          }
        }
      } catch {
        // Closed on cleanup
      }
    })();

    try {
      // 1) Simulate server-side `computerUse` waking `botA` directly via `routingSandBox.ensureReady`
      await service.routingSandBox.ensureReady(
        createDetachedSandContext("parity-cua-wake"),
        botA,
      );
      const winA = service.routingSandBox.getAgentWindowIndex(botA);
      assert.equal(winA, 2);

      // Live SSE `/events` must automatically broadcast `forever-box` transition `absent -> running`!
      await waitFor(
        () =>
          sseEvents.some(
            (ev) =>
              ev.channel === "forever-box" &&
              ev.payload?.agentId === botA &&
              ev.payload?.state === "running",
          ),
        4_000,
        20,
        "live /events SSE forever-box running push after routingSandBox.ensureReady",
      );
      const wakeEventA = sseEvents.find(
        (ev) => ev.channel === "forever-box" && ev.payload?.agentId === botA,
      )!;
      assert.deepEqual(
        wakeEventA.payload.windows.map((w: any) => w.windowIndex),
        [2],
        "SSE forever-box windows must contain ONLY assigned fork window 2 (zero windowIndex: 1)",
      );
      assert.equal(wakeEventA.payload.hostVersion, "1893b61");
      assert.equal(wakeEventA.payload.hostUpdateAvailable, false);

      // `getForeverBoxStatus({ id: botA })` now returns `running` with fork-only `windows: [{ windowIndex: 2, vncUrl }]`
      const postStatusARes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
        method: "POST",
        headers: gwHeaders,
        body: JSON.stringify({ id: botA }),
      });
      assert.equal(postStatusARes.status, 200);
      const postStatusA = (await postStatusARes.json()) as any;
      assert.equal(postStatusA.state, "running");
      assert.equal(postStatusA.windows.length, 1);
      assert.equal(postStatusA.windows[0].windowIndex, 2);
      assert.equal(postStatusA.vncUrl, postStatusA.windows[0].vncUrl);

      // Meanwhile unwoken `botB` is STILL `absent` (Asleep)!
      const preStatusBRes = await fetch(`${gatewayUrl}/api/getForeverBoxStatus`, {
        method: "POST",
        headers: gwHeaders,
        body: JSON.stringify({ id: botB }),
      });
      assert.equal(((await preStatusBRes.json()) as any).state, "absent");

      // And `GetSandBoxRunState` now transitions to `RUNNING` for `botA` and user-level `{}` (while `botB` explicit check is still `HIBERNATED` until woken)
      const userRunStateAfterWake = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/GetSandBoxRunState",
        {},
        ownerToken,
      );
      assert.ok(
        userRunStateAfterWake.data.state === "SAND_BOX_RUN_STATE_RUNNING" ||
          userRunStateAfterWake.data.state === 3,
      );
      const botARunStateAfterWake = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/GetSandBoxRunState",
        { teamBotAgentId: botA },
        ownerToken,
      );
      assert.ok(
        botARunStateAfterWake.data.state === "SAND_BOX_RUN_STATE_RUNNING" ||
          botARunStateAfterWake.data.state === 3,
      );

      // 2) Wake `botB` via `/api/ensureForeverBox` -> receives remaining fork slot `:3` (maxWindows = 3 -> only :2 and :3 exist!)
      const ensureBRes = await fetch(`${gatewayUrl}/api/ensureForeverBox`, {
        method: "POST",
        headers: gwHeaders,
        body: JSON.stringify({ id: botB }),
      });
      assert.equal(ensureBRes.status, 200);
      const ensureB = (await ensureBRes.json()) as any;
      assert.equal(ensureB.state, "running");
      assert.deepEqual(
        ensureB.windows.map((w: any) => w.windowIndex),
        [3],
      );

      // 3) Delete `botA` via `DeleteGrokBotAgent` -> MUST release slot `:2`, purge persisted `window-assignments`, and push `absent` SSE
      const delARes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
        { id: botA },
        ownerToken,
      );
      assert.equal(delARes.status, 200);
      assert.equal(
        service.routingSandBox.getAgentWindowIndex(botA),
        undefined,
        "DeleteGrokBotAgent must immediately release fork window slot in routingSandBox",
      );

      const assignmentsPath = path.join(
        service.config.cursorScratchDir,
        `window-assignments-${WORKER_ID}.json`,
      );
      if (fs.existsSync(assignmentsPath)) {
        const persistedJson = JSON.parse(fs.readFileSync(assignmentsPath, "utf8"));
        assert.equal(
          Object.prototype.hasOwnProperty.call(persistedJson.assignments ?? {}, botA),
          false,
          "Persisted window-assignments file must purge deleted agent entry",
        );
      }

      await waitFor(
        () =>
          sseEvents.some(
            (ev) =>
              ev.channel === "forever-box" &&
              ev.payload?.agentId === botA &&
              ev.payload?.state === "absent",
          ),
        4_000,
        20,
        "live /events SSE forever-box absent push after DeleteGrokBotAgent",
      );

      // 4) Create and wake `botC` -> proves slot `:2` was freed (with maxWindows=3, this would fail if `:2` leaked!)
      const botC = crypto.randomUUID();
      const createC = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { agentId: botC, name: "cua-bot-c" },
        ownerToken,
      );
      assert.equal(createC.status, 200);

      const ensureCRes = await fetch(`${gatewayUrl}/api/ensureForeverBox`, {
        method: "POST",
        headers: gwHeaders,
        body: JSON.stringify({ id: botC }),
      });
      assert.equal(ensureCRes.status, 200);
      const ensureC = (await ensureCRes.json()) as any;
      assert.equal(ensureC.state, "running");
      assert.deepEqual(
        ensureC.windows.map((w: any) => w.windowIndex),
        [2],
        "Newly created botC must reclaim freed fork window slot :2 cleanly",
      );
    } finally {
      sseAbort.abort();
      await ssePump;
    }
  });

  it("5. parses 1920x1200 WebP (VP8, VP8L, VP8X) and PNG binary screenshot dimensions accurately for CUA inline images", () => {
    assert.deepEqual(parseImageDimensionsFromBytes(buildMinimalWebpVp8Header(1920, 1200)), {
      width: 1920,
      height: 1200,
    });
    assert.deepEqual(parseImageDimensionsFromBytes(buildMinimalWebpVp8LHeader(1920, 1200)), {
      width: 1920,
      height: 1200,
    });
    assert.deepEqual(parseImageDimensionsFromBytes(buildMinimalWebpVp8XHeader(1920, 1200)), {
      width: 1920,
      height: 1200,
    });
    assert.deepEqual(parseImageDimensionsFromBytes(buildMinimalPngHeader(1920, 1200)), {
      width: 1920,
      height: 1200,
    });
  });

  it("6. auto-provisions starred default Main Bot (tbs0 + tbs1) on PKCE /auth/poll and first ListGrokBotAgents hydration without requiring client EnsureGrokBotDefaultMainAgent", async () => {
    assert.ok(service);
    const baseUrl = service.listenUrl;

    // 6A. Fresh tenant C (no prior EnsureGrokBotDefaultMainAgent call, matching SAND_ISOLATED_DEPLOYMENT=1 desktop startup)
    const tenantCToken = mintTenantJwt(service.config.jwtSecret, 303);
    const firstListC = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantCToken,
    );
    assert.equal(firstListC.status, 200);
    assert.equal((firstListC.data.agents ?? []).length, 1);
    const mainC = String(firstListC.data.agents[0].id ?? firstListC.data.agents[0].agentId);
    assert.equal(firstListC.data.agents[0].name, "Grok Bot");

    const rtC = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      tenantCToken,
    );
    assert.equal(rtC.status, 200);
    assert.equal(rtC.data.settings?.mainAgentId, mainC);
    assert.deepEqual(rtC.data.settings?.pinnedAgents?.agentIds, [mainC]);

    const entriesC = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId: mainC, limit: 10 },
      tenantCToken,
    );
    assert.equal(entriesC.status, 200);
    const decodedC = decodeTranscriptEntryBodies(entriesC.data.entries ?? []);
    assert.equal(decodedC.length, 2);
    assert.equal(decodedC[0]!.entryId, "tbs0");
    assert.equal(decodedC[1]!.entryId, "tbs1");

    // Deleting the auto-seeded Main Bot must NOT spuriously resurrect it on subsequent ListGrokBotAgents calls
    const delC = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
      { id: mainC },
      tenantCToken,
    );
    assert.equal(delC.status, 200);
    const secondListC = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantCToken,
    );
    assert.equal(secondListC.status, 200);
    assert.equal((secondListC.data.agents ?? []).length, 0);

    // 6B. Interactive PKCE /loginDeepControl -> /auth/poll bootstrap hook
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
    const uuid = crypto.randomUUID();
    const loginGet = await fetch(
      `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
    );
    assert.equal(loginGet.status, 200);
    const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ uuid, challenge, password: ADMIN_PASSWORD, action: "approve" }),
    });
    assert.equal(approveRes.status, 200);
    const pollRes = await fetch(
      `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
    );
    assert.equal(pollRes.status, 200);
    const pollJson = (await pollRes.json()) as { accessToken?: string };
    assert.ok(typeof pollJson.accessToken === "string" && pollJson.accessToken.length > 0);
  });
});
