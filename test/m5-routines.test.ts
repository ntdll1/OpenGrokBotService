/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  AUTOMATION_WAKE_CUE,
  RoutinesController,
  WATCH_FAMILY_AUTOMATIONS,
  computeNextScheduleRunAtMs,
  estimateScheduleMinIntervalMs,
  parseFiveFieldCron,
  registerRoutinesController,
} from "../src/ogbs/edge/routines-controller.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  type ConnectRpcDispatcher,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_ROUTINES_WORKTREE = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-t2a-grokbot-117-routines.png",
);
const SCREENSHOT_ROUTINES_MAIN_REPO = path.join(
  MAIN_REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-t2a-grokbot-117-routines.png",
);

const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const ADMIN_PASSWORD = "m5-t2a-routines-secret";
const textDecoder = new TextDecoder();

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

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, signal);
  } catch {}
  try {
    process.kill(pid, signal);
  } catch {}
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

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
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
  const tokens = (await pollRes.json()) as { accessToken: string };
  assert.ok(tokens.accessToken.length > 20);
  return tokens.accessToken;
}

function mintHs256TenantJwt(
  jwtSecret: string,
  claims: { userId: number; sub: string; email: string },
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      userId: claims.userId,
      email: claims.email,
      iat: exp - 3600,
      exp,
    }),
    "utf8",
  ).toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.createHmac("sha256", jwtSecret).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${sig}`;
}

/**
 * Mirrors `Grok Bot 1.17.0` `asar-1.17` `Ci(e)` validator (`index.eager-common-2-1hVkLBWx.js`).
 */
function isValidGrokBot117AutomationRecordJson(rawJson: string): boolean {
  let e: any;
  try {
    e = JSON.parse(rawJson);
  } catch {
    return false;
  }
  return Boolean(
    e &&
      typeof e === "object" &&
      typeof e.id === "string" &&
      typeof e.name === "string" &&
      typeof e.prompt === "string" &&
      e.trigger &&
      typeof e.trigger === "object" &&
      typeof e.schedule === "string" &&
      typeof e.triggerDescription === "string" &&
      typeof e.isEnabled === "boolean" &&
      typeof e.createdAt === "number" &&
      typeof e.filePath === "string" &&
      Array.isArray(e.runs),
  );
}

function isValidGrokBot117TriggerPresentationJson(rawJson: string): boolean {
  let t: any;
  try {
    t = JSON.parse(rawJson);
  } catch {
    return false;
  }
  return Boolean(
    t &&
      typeof t === "object" &&
      t.version === 1 &&
      t.trigger &&
      typeof t.trigger === "object" &&
      typeof t.trigger.type === "string",
  );
}

interface WatchFrameEnvelope {
  readonly frameCase: string;
  readonly value: Record<string, any>;
}

async function openWatchTranscriptsStream(
  baseUrl: string,
  token: string,
  body: Record<string, unknown>,
): Promise<{
  readonly frames: WatchFrameEnvelope[];
  close(): Promise<void>;
}> {
  const reqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
  const frameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
  const reqMsg = reqType.fromJson(body as any);
  const jsonBytes = Buffer.from(reqMsg.toJsonString(), "utf8");
  const reqEnvelope = Buffer.alloc(5 + jsonBytes.byteLength);
  reqEnvelope[0] = 0;
  reqEnvelope.writeUInt32BE(jsonBytes.byteLength, 1);
  jsonBytes.copy(reqEnvelope, 5);

  const abortCtrl = new AbortController();
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+json",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${token}`,
    },
    body: reqEnvelope,
    signal: abortCtrl.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body, "Expected streaming response body");

  const frames: WatchFrameEnvelope[] = [];
  const decoder = new ConnectEnvelopeDecoder();
  const reader = res.body.getReader();

  const pumpPromise = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const rawFrames = decoder.push(value);
        for (const f of rawFrames) {
          if ((f.flags & CONNECT_FLAG_END_STREAM) !== 0) {
            return;
          }
          const payload =
            (f.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(f.data)
              : f.data;
          const parsedJson = JSON.parse(textDecoder.decode(payload));
          const protoMsg = frameType.fromJson(parsedJson) as any;
          if (protoMsg?.frame?.case) {
            frames.push({
              frameCase: String(protoMsg.frame.case),
              value: (protoMsg.frame.value ?? {}) as Record<string, any>,
            });
          }
        }
      }
    } catch {
      // Ignore abort on close
    }
  })();

  await waitFor(
    () => frames.some((f) => f.frameCase === "connected"),
    5_000,
    25,
    "WatchGrokBotTranscripts connected handshake",
  );

  return {
    frames,
    async close() {
      abortCtrl.abort();
      try {
        await reader.cancel();
      } catch {}
      await pumpPromise;
    },
  };
}

describe("M5-T2A: Scheduled Routines & Automations Controller, Cron Scheduler, Multi-Tenant Isolation & Grok Bot 1.17.0 UI", () => {
  let tmpDataDir = "";
  let service: RunningOpenGrokBotService;
  let routinesController: RoutinesController;
  let baseUrl = "";
  let tenantAToken = "";
  let tenantBToken = "";
  let mutableClockOffsetMs = 0;

  before(async () => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-t2a-routines-"));
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: tmpDataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET: "m5-t2a-jwt-secret-key-for-multi-tenant-tests",
      SANDBOX_ENABLED: "false",
    });

    service = await bootOpenGrokBotService(cfg);
    assert.equal(
      RESERVED_HOST_PORTS.has(service.port),
      false,
      `Service bound reserved host port ${service.port}`,
    );
    baseUrl = service.listenUrl;

    // Mount `registerRoutinesController` onto the live `HttpEdgeServer` ConnectRPC dispatcher
    const liveDispatcher = (
      service.httpServer as unknown as { readonly dispatcher: ConnectRpcDispatcher }
    ).dispatcher;
    routinesController = registerRoutinesController(liveDispatcher, {
      config: service.config,
      auth: service.auth,
      ledgerDb: service.ledgerDb,
      watchHub: service.watchHub,
      host: service.host,
      workerPool: service.workerPool,
      schedulerTickMs: 40,
      now: () => Date.now() + mutableClockOffsetMs,
    });

    tenantAToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
    tenantBToken = mintHs256TenantJwt(service.config.jwtSecret, {
      userId: 202,
      sub: "auth0|tenant-b-m5t2a",
      email: "tenant-b@ogbs.local",
    });
  });

  after(async () => {
    mutableClockOffsetMs = 0;
    await routinesController?.close();
    await service?.shutdown();
    if (tmpDataDir && fs.existsSync(tmpDataDir)) {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    }
  });

  it("1. bridges e4c9fc7 FileAutomationStore and 1.17.0 *Automation* / *Routine* dual RPC aliases with Ci(e) recordJson, triggerPresentationJson & Tag-8 agent_state_changed", async () => {
    const createRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M5-T2A Dual Alias Bot" },
      tenantAToken,
    );
    assert.equal(createRes.status, 200);
    const agentId = String(createRes.data.agent.agentId || createRes.data.agent.id);

    const watchA = await openWatchTranscriptsStream(baseUrl, tenantAToken, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      // Seed 1 automation directly in e4c9fc7's native FileAutomationStore to verify automatic discovery
      const tm = service.host.sandHost.transcript as any;
      const hostAutoStore = tm.sessionStore.automationStoreFor(agentId);
      const nativeStored = hostAutoStore.upsert(
        {
          name: "Native Store Sync Audit",
          prompt: "Audit nightly backup checksums and report anomalies.",
          trigger: { type: "cron", schedule: "0 2 * * *" },
          isEnabled: true,
        },
        "user",
        Date.now(),
      );
      assert.ok(nativeStored?.id, "Expected native FileAutomationStore.upsert to mint an id");

      // Create a 2nd routine via RoutinesController and verify Tag-8 `agentStateChanged` push
      const watchOffsetBeforeCreate = watchA.frames.length;
      const created = await routinesController.createRoutine({
        agentId,
        ownerUserId: 1,
        name: "Weekday PR Digest",
        prompt: "Summarize open pull requests and highlight stale reviews.",
        schedule: "0 9 * * 1-5",
        timeZone: "UTC",
        isEnabled: true,
      });
      assert.equal(created.automationId, created.routineId, "automationId and routineId must map 1:1");

      await waitFor(
        () =>
          watchA.frames
            .slice(watchOffsetBeforeCreate)
            .some(
              (f) =>
                f.frameCase === "agentStateChanged" &&
                f.value.agentId === agentId &&
                Array.isArray(f.value.families) &&
                f.value.families.includes(WATCH_FAMILY_AUTOMATIONS),
            ),
        4_000,
        25,
        "Tag-8 agentStateChanged(automations) after createRoutine",
      );

      // Query via `ListGrokBotAgentAutomations`
      const listAutos = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentAutomations",
        { agentId, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(listAutos.status, 200);
      assert.equal(listAutos.data.automations.length, 2);
      for (const a of listAutos.data.automations) {
        assert.equal(
          isValidGrokBot117AutomationRecordJson(a.recordJson),
          true,
          `recordJson failed Grok Bot 1.17.0 Ci(e) schema check: ${a.recordJson}`,
        );
      }

      // Query via `ListGrokBotAgentRoutines`
      const listRoutines = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentRoutines",
        { agentId, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(listRoutines.status, 200);
      assert.equal(listRoutines.data.routines.length, 2);
      const prRoutine = listRoutines.data.routines.find(
        (r: any) => r.automationId === created.automationId,
      );
      assert.ok(prRoutine);
      assert.equal(prRoutine.routineId, created.automationId);
      assert.equal(prRoutine.name, "Weekday PR Digest");
      assert.equal(prRoutine.isEnabled, true);
      assert.ok(Number(prRoutine.nextRunAtMs) > Date.now());
      assert.equal(
        isValidGrokBot117TriggerPresentationJson(prRoutine.triggerPresentationJson),
        true,
        `triggerPresentationJson failed 1.17.0 schema check: ${prRoutine.triggerPresentationJson}`,
      );
      assert.equal(isValidGrokBot117AutomationRecordJson(prRoutine.recordJson), true);

      // Query via `ListGrokBotAccountAutomations`
      const accountAutos = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAccountAutomations",
        { timeZone: "UTC", agentIds: [agentId] },
        tenantAToken,
      );
      assert.equal(accountAutos.status, 200);
      assert.equal(accountAutos.data.agents.length, 1);
      assert.equal(accountAutos.data.agents[0].agentId, agentId);
      assert.equal(accountAutos.data.agents[0].automations.length, 2);

      // Toggle off via `SetGrokBotAgentRoutineEnabled` and back on via `SetGrokBotAgentAutomationEnabled`
      const disableRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentRoutineEnabled",
        { agentId, automationId: created.automationId, isEnabled: false, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(disableRes.status, 200);
      assert.equal(Boolean(disableRes.data.routine.isEnabled), false);
      assert.equal(JSON.parse(disableRes.data.routine.recordJson).isEnabled, false);

      const enableRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentAutomationEnabled",
        { agentId, automationId: created.automationId, isEnabled: true, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(enableRes.status, 200);
      const reEnabled = enableRes.data.automations.find(
        (a: any) => a.automationId === created.automationId,
      );
      assert.equal(JSON.parse(reEnabled.recordJson).isEnabled, true);

      // Team flag toggle via `SetGrokBotAgentRoutineForTeam`
      const teamRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentRoutineForTeam",
        { agentId, automationId: created.automationId, forTeam: true, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(teamRes.status, 200);
      assert.equal(teamRes.data.routine.isTeamRoutine, true);

      // Delete one via `DeleteGrokBotAgentAutomation` and the other via `DeleteGrokBotAgentRoutine`
      const delAutoRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgentAutomation",
        { agentId, automationId: nativeStored.id, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(delAutoRes.status, 200);
      assert.equal(delAutoRes.data.automations.length, 1);

      const delRoutineRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgentRoutine",
        { agentId, automationId: created.automationId, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(delRoutineRes.status, 200);

      const afterDelete = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentRoutines",
        { agentId, timeZone: "UTC" },
        tenantAToken,
      );
      assert.equal(afterDelete.status, 200);
      assert.equal((afterDelete.data.routines ?? []).length, 0);
    } finally {
      await watchA.close();
    }
  });

  it("2. enforces 5-minute minimum cron interval & supports UpdateState(target='routine') create/pause/resume/update/delete lifecycle", async () => {
    // Direct unit checks on cron parser & minimum interval estimator
    const parsed = parseFiveFieldCron("*/15 9-17 * * MON-FRI");
    assert.equal(parsed.minutes.has(0) && parsed.minutes.has(15) && parsed.minutes.has(45), true);
    assert.equal(parsed.daysOfWeek.has(1) && parsed.daysOfWeek.has(5) && !parsed.daysOfWeek.has(0), true);
    assert.equal(estimateScheduleMinIntervalMs("* * * * *"), 60_000);
    assert.equal(estimateScheduleMinIntervalMs("*/2 * * * *"), 120_000);
    assert.equal(estimateScheduleMinIntervalMs("*/5 * * * *"), 300_000);

    const anchorMs = Date.UTC(2027, 0, 2, 8, 12, 0);
    const nextAt = computeNextScheduleRunAtMs("30 9 * * *", anchorMs, "UTC");
    assert.equal(nextAt, Date.UTC(2027, 0, 2, 9, 30, 0));

    const createBot = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M5-T2A UpdateState Bot" },
      tenantAToken,
    );
    assert.equal(createBot.status, 200);
    const agentId = String(createBot.data.agent.agentId || createBot.data.agent.id);

    // Reject sub-5-minute cron schedule via UpdateState(target="routine")
    const tooFrequent = await routinesController.executeUpdateStateRoutine({
      agentId,
      ownerUserId: 1,
      target: "routine",
      action: "create",
      name: "Too Fast Poll",
      prompt: "Poll every 2 minutes",
      schedule: "*/2 * * * *",
    });
    assert.equal(tooFrequent.ok, false);
    assert.match(String(tooFrequent.reason), /at least 5 minutes apart/i);

    // Execute full lifecycle through the MCP-compatible UpdateState tool
    const tool = routinesController.createUpdateStateRoutineTool(agentId, 1);
    const createMsg = await tool.execute({
      target: "routine",
      action: "create",
      id: "ops-health-check",
      name: "Ops Health Check",
      prompt: "Verify API gateway latency and error budget.",
      schedule: "*/10 * * * *",
    });
    assert.match(String(createMsg), /Saved routine "Ops Health Check"/);

    await tool.execute({
      target: "routine",
      action: "pause",
      id: "ops-health-check",
    });
    let fetched = routinesController.getRoutineOrThrow(agentId, "ops-health-check", 1);
    assert.equal(fetched.isEnabled, false);
    assert.equal(fetched.nextRunAtMs, null);

    await tool.execute({
      target: "routine",
      action: "resume",
      id: "ops-health-check",
    });
    fetched = routinesController.getRoutineOrThrow(agentId, "ops-health-check", 1);
    assert.equal(fetched.isEnabled, true);
    assert.ok(fetched.nextRunAtMs !== null && fetched.nextRunAtMs > Date.now());

    await tool.execute({
      target: "routine",
      action: "update",
      id: "ops-health-check",
      name: "Ops Health Check v2",
      schedule: "*/15 * * * *",
    });
    fetched = routinesController.getRoutineOrThrow(agentId, "ops-health-check", 1);
    assert.equal(fetched.name, "Ops Health Check v2");
    assert.equal(fetched.schedule, "*/15 * * * *");

    await tool.execute({
      target: "routine",
      action: "delete",
      id: "ops-health-check",
    });
    assert.equal(routinesController.listAgentRoutines(agentId, 1).length, 0);
  });

  it("3. triggers hidden [routine] turns on RunGrokBotAgentAutomationNow and scheduled Cron due ticks, committing to ledger & updating run history", async () => {
    const createBot = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "M5-T2A Cron & RunNow Bot" },
      tenantAToken,
    );
    assert.equal(createBot.status, 200);
    const agentId = String(createBot.data.agent.agentId || createBot.data.agent.id);

    const watch = await openWatchTranscriptsStream(baseUrl, tenantAToken, {
      cursors: [{ agentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      const routine = await routinesController.createRoutine({
        agentId,
        ownerUserId: 1,
        automationId: "quarter-hour-digest",
        name: "Quarter-Hour Digest",
        prompt: "Check deployment queue and post concise release status.",
        schedule: "*/15 * * * *",
        timeZone: "UTC",
        isEnabled: true,
      });

      // 3a. Manual `RunGrokBotAgentAutomationNow` RPC
      const runNowRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RunGrokBotAgentAutomationNow",
        { agentId, automationId: routine.automationId, sessionId: "" },
        tenantAToken,
      );
      assert.equal(runNowRes.status, 200);

      const entriesAfterManual = [...service.ledgerDb.listTranscriptEntries({ agentId, limit: 20 }).entries].sort(
        (a, b) => Number(a.seq) - Number(b.seq),
      );
      assert.equal(entriesAfterManual.length, 2);

      const wakeEntryJson = JSON.parse(textDecoder.decode(entriesAfterManual[0]!.body));
      assert.equal(wakeEntryJson.role, "user");
      assert.equal(wakeEntryJson.isHidden, true, "Routine wake cue entry must be marked isHidden: true");
      assert.equal(wakeEntryJson.requestSource, "automation");
      assert.equal(
        String(wakeEntryJson.content).startsWith(`${AUTOMATION_WAKE_CUE} "Quarter-Hour Digest"`),
        true,
        `Expected wake prompt to start with ${AUTOMATION_WAKE_CUE}, got: ${String(wakeEntryJson.content)}`,
      );
      assert.match(String(wakeEntryJson.content), /was run on demand/);

      const replyEntryJson = JSON.parse(textDecoder.decode(entriesAfterManual[1]!.body));
      assert.equal(replyEntryJson.kind, "send-message");
      assert.match(String(replyEntryJson.message?.content), /Quarter-Hour Digest/);

      // Sidebar preview summary must skip `isHidden: true` wake prompt and pick the assistant send-message
      const latestVisible = service.ledgerDb.getLatestVisibleMessageSummary(agentId);
      assert.ok(latestVisible);
      assert.equal(latestVisible.entryKind, "send-message");

      const afterManualRecord = routinesController.getRoutineOrThrow(agentId, routine.automationId, 1);
      assert.equal(afterManualRecord.runs.length, 1);
      assert.equal(afterManualRecord.runs[0]!.trigger, "manual");
      assert.equal(afterManualRecord.runs[0]!.status, "ok");
      assert.ok(afterManualRecord.lastRunAtMs !== null);
      const scheduledDueTargetMs = afterManualRecord.nextRunAtMs!;
      assert.ok(scheduledDueTargetMs > Date.now());

      // 3b. Scheduled 5-field Cron due firing when clock reaches `nextRunAtMs`
      const watchIdxBeforeCron = watch.frames.length;
      mutableClockOffsetMs = scheduledDueTargetMs - Date.now() + 1_000;

      await waitFor(
        () => {
          const updated = routinesController.getRoutineOrThrow(agentId, routine.automationId, 1);
          return updated.runs.length >= 2;
        },
        4_000,
        30,
        "Scheduled 5-field cron tick execution",
      );

      const afterCronRecord = routinesController.getRoutineOrThrow(agentId, routine.automationId, 1);
      assert.equal(afterCronRecord.runs[0]!.trigger, "scheduled");
      assert.equal(afterCronRecord.runs[0]!.status, "ok");
      assert.ok(
        afterCronRecord.nextRunAtMs! > scheduledDueTargetMs,
        "nextRunAtMs must advance to the next 15-minute cron boundary after firing",
      );

      const entriesAfterCron = [...service.ledgerDb.listTranscriptEntries({ agentId, limit: 20 }).entries].sort(
        (a, b) => Number(a.seq) - Number(b.seq),
      );
      assert.equal(entriesAfterCron.length, 4);
      const cronWakeJson = JSON.parse(textDecoder.decode(entriesAfterCron[2]!.body));
      assert.equal(cronWakeJson.isHidden, true);
      assert.match(String(cronWakeJson.content), /is due\. Trigger:/);

      await waitFor(
        () =>
          watch.frames
            .slice(watchIdxBeforeCron)
            .some(
              (f) =>
                f.frameCase === "agentStateChanged" &&
                f.value.agentId === agentId &&
                Array.isArray(f.value.families) &&
                f.value.families.includes(WATCH_FAMILY_AUTOMATIONS),
            ),
        3_000,
        25,
        "Tag-8 agentStateChanged broadcast after scheduled cron turn",
      );
    } finally {
      mutableClockOffsetMs = 0;
      await watch.close();
    }
  });

  it("4. enforces 401 unauthenticated rejection and strict 403 multi-tenant isolation across RPCs and Watch streams", async () => {
    const createA = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Tenant A Private Routine Bot" },
      tenantAToken,
    );
    assert.equal(createA.status, 200);
    const agentA = String(createA.data.agent.agentId || createA.data.agent.id);

    const routineA = await routinesController.createRoutine({
      agentId: agentA,
      ownerUserId: 1,
      name: "Tenant A Confidential Payroll Audit",
      prompt: "Audit confidential payroll ledger.",
      schedule: "0 8 * * *",
    });

    const createB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Tenant B Routine Bot" },
      tenantBToken,
    );
    assert.equal(createB.status, 200);
    const agentB = String(createB.data.agent.agentId || createB.data.agent.id);

    const routineB = await routinesController.createRoutine({
      agentId: agentB,
      ownerUserId: 202,
      name: "Tenant B Build Sweep",
      prompt: "Check Tenant B CI pipeline.",
      schedule: "0 11 * * *",
    });

    // Unauthenticated call -> 401
    const unauthRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgentRoutines",
      { agentId: agentA },
    );
    assert.equal(unauthRes.status, 401);
    assert.equal(unauthRes.data.code, "unauthenticated");

    // Tenant B attempting read/toggle/run/delete on Tenant A's agent -> 403 PermissionDenied
    for (const [rpcName, payload] of [
      ["ListGrokBotAgentRoutines", { agentId: agentA }],
      ["ListGrokBotAgentAutomations", { agentId: agentA }],
      ["ListGrokBotAccountAutomations", { agentIds: [agentA] }],
      [
        "SetGrokBotAgentRoutineEnabled",
        { agentId: agentA, automationId: routineA.automationId, isEnabled: false },
      ],
      ["RunGrokBotAgentAutomationNow", { agentId: agentA, automationId: routineA.automationId }],
      ["DeleteGrokBotAgentRoutine", { agentId: agentA, automationId: routineA.automationId }],
    ] as const) {
      const forbidden = await callConnectJson(
        baseUrl,
        `aiserver.v1.GrokBotService/${rpcName}`,
        payload,
        tenantBToken,
      );
      assert.equal(forbidden.status, 403, `Expected 403 for Tenant B on ${rpcName}, got ${forbidden.status}`);
      assert.equal(forbidden.data.code, "permission_denied");
    }

    // Tenant B listing account automations without explicit agentIds sees ONLY `agentB`
    const accountListB = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAccountAutomations",
      { timeZone: "UTC" },
      tenantBToken,
    );
    assert.equal(accountListB.status, 200);
    const returnedAgentIdsForB = (accountListB.data.agents ?? []).map((g: any) => g.agentId);
    assert.deepEqual(returnedAgentIdsForB, [agentB]);
    assert.equal(accountListB.data.agents[0].automations[0].automationId, routineB.automationId);

    // Concurrent Watch stream tenant isolation: Tenant A mutations never leak Tag-8 frames to Tenant B
    const watchA = await openWatchTranscriptsStream(baseUrl, tenantAToken, {
      cursors: [{ agentId: agentA, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });
    const watchB = await openWatchTranscriptsStream(baseUrl, tenantBToken, {
      cursors: [{ agentId: agentB, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    try {
      const idxA = watchA.frames.length;
      const idxB = watchB.frames.length;

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentRoutineEnabled",
        { agentId: agentA, automationId: routineA.automationId, isEnabled: false, timeZone: "UTC" },
        tenantAToken,
      );

      await waitFor(
        () =>
          watchA.frames
            .slice(idxA)
            .some((f) => f.frameCase === "agentStateChanged" && f.value.agentId === agentA),
        3_000,
        25,
        "Tenant A receives Tag-8 agentStateChanged",
      );
      await sleep(120);

      const leakedToB = watchB.frames
        .slice(idxB)
        .filter((f) => f.frameCase === "agentStateChanged" && f.value.agentId === agentA);
      assert.deepEqual(leakedToB, [], "Tenant B must receive zero Tag-8 frames for Tenant A's agent");
    } finally {
      await watchA.close();
      await watchB.close();
    }
  });

  it("5. launches unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb (123..137), opens the Routines panel, and captures real UI screenshot", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    // Ensure >= 6 conversations exist for Tenant A so Grok Bot 1.17.0 renders the full vertical sidebar
    const fillerNames = ["Infra Triage", "Release Notes", "DB Migration", "API Metrics"];
    for (const filler of fillerNames) {
      const res = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: filler },
        tenantAToken,
      );
      assert.equal(res.status, 200);
      const fid = String(res.data.agent.agentId || res.data.agent.id);
      service.ledgerDb.appendOrUpdateEntry({
        agentId: fid,
        entryId: "t0s0",
        entryKind: "send-message",
        body: {
          id: "t0s0",
          kind: "send-message",
          timestampMs: Date.now() - 60_000,
          streaming: false,
          message: { type: "text", content: `${filler} standing by.` },
        },
      });
    }

    // Create the featured Main Bot with scheduled Routines & conversation entries
    const mainBotRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        name: "Ops Routine Monitor",
        description: "Automated reliability & scheduled routine coordinator",
      },
      tenantAToken,
    );
    assert.equal(mainBotRes.status, 200);
    const mainBotId = String(mainBotRes.data.agent.agentId || mainBotRes.data.agent.id);

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: mainBotId },
      tenantAToken,
    );
    assert.equal(setMainRes.status, 200);

    // Seed realistic conversation messages + 3 scheduled Routines (plus 1 executed run)
    const baseTs = Date.now();
    service.ledgerDb.appendOrUpdateEntry({
      agentId: mainBotId,
      entryId: "t0u",
      entryKind: "message",
      body: {
        id: "t0u",
        kind: "message",
        role: "user",
        timestampMs: baseTs - 3_000,
        content:
          "Configure three scheduled routines: Cluster Health Sweep (every 15m), Daily Security Audit (09:00 UTC), and Weekday PR Digest (10:00 UTC Mon-Fri), then run Cluster Health Sweep once now.",
      },
    });
    service.ledgerDb.appendOrUpdateEntry({
      agentId: mainBotId,
      entryId: "t0s0",
      entryKind: "send-message",
      body: {
        id: "t0s0",
        kind: "send-message",
        timestampMs: baseTs - 2_000,
        streaming: false,
        message: {
          type: "text",
          content:
            "All three scheduled routines are active and synced (`*/15 * * * *`, `0 9 * * *`, `0 10 * * 1-5`). Running **Cluster Health Sweep** on demand now.",
        },
      },
    });

    const sweepRoutine = await routinesController.createRoutine({
      agentId: mainBotId,
      ownerUserId: 1,
      automationId: "cluster-health-sweep",
      name: "Cluster Health Sweep",
      prompt: "All 12 control-plane endpoints healthy; p99 ConnectRPC latency 8.4 ms, 0 error spikes.",
      schedule: "*/15 * * * *",
      timeZone: "UTC",
      isEnabled: true,
    });
    await routinesController.createRoutine({
      agentId: mainBotId,
      ownerUserId: 1,
      automationId: "daily-security-audit",
      name: "Daily Security Audit",
      prompt: "Verify JWT rotation, tenant isolation boundaries, and zero unauthorized egress.",
      schedule: "0 9 * * *",
      timeZone: "UTC",
      isEnabled: true,
    });
    await routinesController.createRoutine({
      agentId: mainBotId,
      ownerUserId: 1,
      automationId: "weekday-pr-digest",
      name: "Weekday PR Digest",
      prompt: "Summarize open pull requests and highlight pending code reviews.",
      schedule: "0 10 * * 1-5",
      timeZone: "UTC",
      isEnabled: true,
    });

    // Execute one manual RunNow so both the run history and `[routine]` report bubble appear live
    await routinesController.runRoutineNow(mainBotId, sweepRoutine.automationId, 1, {
      trigger: "manual",
    });

    // Refresh roster order and locate row index of `mainBotId`
    const rosterRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(rosterRes.status, 200);
    const tenantAAgents = (rosterRes.data.agents ?? []).filter(
      (a: any) => String(a.name) !== "Tenant B Routine Bot",
    );
    assert.ok(tenantAAgents.length >= 6);
    const sortedIds = [...(rosterRes.data.agents ?? [])]
      .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
      .map((a: any) => String(a.agentId || a.id));
    const mainRowIndex = Math.max(0, sortedIds.indexOf(mainBotId));

    // Strictly use M5-T2A's isolated Xvfb display range [123, 137]
    const displayNum = findFreeDisplay(123, 137);
    assert.ok(
      displayNum >= 123 && displayNum <= 137,
      `Expected Xvfb display in [123, 137], got :${displayNum}`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5t2a-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_ROUTINES_WORKTREE), { recursive: true });
    fs.mkdirSync(path.dirname(SCREENSHOT_ROUTINES_MAIN_REPO), { recursive: true });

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

      await sleep(1800);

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
          await sleep(300);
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
            await sleep(350);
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
          body: JSON.stringify({ uuid, challenge, password: ADMIN_PASSWORD, action: "approve" }),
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
          const hasListAgents = reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200);
          return hasPoll200 && hasListAgents;
        },
        15_000,
        150,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2200);

      // Re-focus main window & select `Ops Routine Monitor` row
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

      const rowCenterY = 90 + mainRowIndex * 58;
      execFileSync(
        "/usr/bin/xdotool",
        ["mousemove", "110", String(rowCenterY), "click", "1"],
        { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
      );
      await sleep(1400);

      // Broadcast a fresh Tag-8 `automations` change & toggle open the right-hand InfoPane (`Ctrl+Alt+b`)
      await routinesController.broadcastAutomationsStateChanged(mainBotId, 1);
      execFileSync(
        "/usr/bin/xdotool",
        ["key", "--window", winId, "ctrl+alt+b"],
        { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
      );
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
          SCREENSHOT_ROUTINES_WORKTREE,
        ],
        { stdio: "inherit" },
      );

      assert.equal(fs.existsSync(SCREENSHOT_ROUTINES_WORKTREE), true);
      const stat = fs.statSync(SCREENSHOT_ROUTINES_WORKTREE);
      assert.ok(
        stat.size > 35 * 1024,
        `Expected real Grok Bot 1.17.0 UI screenshot > 35KB, got ${stat.size} bytes`,
      );
      fs.copyFileSync(SCREENSHOT_ROUTINES_WORKTREE, SCREENSHOT_ROUTINES_MAIN_REPO);

      const clientReqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
      const routineRpcsHit = clientReqs.filter(
        (r) =>
          r.url.includes("ListGrokBotAgentAutomations") ||
          r.url.includes("ListGrokBotAccountAutomations") ||
          r.url.includes("ListGrokBotAgentRoutines"),
      );
      assert.ok(
        routineRpcsHit.length > 0,
        `Expected real Grok Bot 1.17.0 desktop client to query Routines/Automations RPCs, saw URLs: ${[...new Set(clientReqs.map((r) => r.url))].join(", ")}`,
      );

      const unexpected5xx = clientReqs.filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Real Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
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
