import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  DEFAULT_STATSIG_DYNAMIC_CONFIGS,
  DEFAULT_STATSIG_FEATURE_GATES,
  STATSIG_KILL_SWITCH_GATE_NAMES,
  buildStatsigBootstrapResponse,
  statsigDjb2Hash,
} from "../src/ogbs/edge/statsig-bootstrap-data.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import type { RunningOpenGrokBotService } from "../src/ogbs/index.ts";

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

describe("V051-F6-CONT: djb2 BootstrapStatsig (live avatar motion & Roster V2) + V051-QA 4 RBAC boundary fixes", () => {
  const ADMIN_PASSWORD = "v051-f6-admin-password";
  const JWT_SECRET = "v051-f6-jwt-secret-0123456789abcdef0123456789";

  let tmpRoot: string;
  let service: RunningOpenGrokBotService | undefined;
  let baseUrl: string;
  let tenantAToken: string;
  let tenantBToken: string;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f6-"));
    const dataDir = path.join(tmpRoot, "data");
    const workerPoolJson = JSON.stringify([
      {
        workerId: "worker-a",
        host: "127.0.0.1",
        execPort: 41337,
        execToken: "exec-tok-worker-a-0123456789",
        gatewayPort: 41340,
        gatewayToken: "gw-tok-worker-a-0123456789",
        vncPort: 46080,
        forkVncPort: 46081,
        networkToken: "net-tok-worker-a-0123456789",
      },
      {
        workerId: "worker-b",
        host: "127.0.0.1",
        execPort: 42337,
        execToken: "exec-tok-worker-b-0123456789",
        gatewayPort: 42340,
        gatewayToken: "gw-tok-worker-b-0123456789",
        vncPort: 47080,
        forkVncPort: 47081,
        networkToken: "net-tok-worker-b-0123456789",
      },
    ]);

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      SANDBOX_WORKERS_JSON: workerPoolJson,
    });

    service = await bootOpenGrokBotService(cfg, {
      userComputerHeartbeatMs: 200,
      watchOptions: { heartbeatIntervalMs: 500 },
    });
    baseUrl = service.listenUrl;

    tenantAToken = mintHs256TenantToken(JWT_SECRET, {
      userId: 1,
      sub: "auth0|v051-f6-tenant-a-1",
      email: "tenant-a@ogbs.local",
    });
    tenantBToken = mintHs256TenantToken(JWT_SECRET, {
      userId: 202,
      sub: "auth0|v051-f6-tenant-b-202",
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

  it("1. BootstrapStatsig returns djb2-hashed gates activating avatar motion & Roster V2, keeps config non-empty with previousResponseHash, forces kill_switches false, and leaks zero PII/tokens", async () => {
    // 1A. Exact djb2 hash parity & zero-collision check across all 247 gates and 23 dynamic configs
    assert.equal(statsigDjb2Hash("grok_bot_avatar_motion_states"), "2620879605");
    assert.equal(statsigDjb2Hash("sand_roster_v2"), "2507283125");
    assert.equal(statsigDjb2Hash("sand_desktop_present_park"), "1172462860");
    assert.equal(statsigDjb2Hash("grok_bot_mcp_desktop_stdio"), "567148561");
    assert.equal(Object.keys(DEFAULT_STATSIG_FEATURE_GATES).length, 247);
    assert.equal(Object.keys(DEFAULT_STATSIG_DYNAMIC_CONFIGS).length, 23);

    const seenGateHashes = new Set<string>();
    for (const gateName of Object.keys(DEFAULT_STATSIG_FEATURE_GATES)) {
      const h = statsigDjb2Hash(gateName);
      assert.equal(seenGateHashes.has(h), false, `Unexpected djb2 collision on gate "${gateName}"`);
      seenGateHashes.add(h);
    }

    const seenCfgHashes = new Set<string>();
    for (const cfgName of Object.keys(DEFAULT_STATSIG_DYNAMIC_CONFIGS)) {
      const h = statsigDjb2Hash(cfgName);
      assert.equal(seenCfgHashes.has(h), false, `Unexpected djb2 collision on config "${cfgName}"`);
      seenCfgHashes.add(h);
    }

    // 1B. Live Connect RPC BootstrapStatsig check (unauthenticated + authenticated + previousResponseHash)
    const firstRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.AnalyticsService/BootstrapStatsig",
      { operatingSystem: "linux" },
    );
    assert.equal(firstRes.status, 200);
    assert.equal(typeof firstRes.data.config, "string");
    assert.ok(firstRes.data.config.length > 1000, "BootstrapStatsig config string must be non-empty");
    assert.equal(Boolean(firstRes.data.notModified), false);
    assert.match(String(firstRes.data.responseHash), /^[0-9a-f]{16}$/);

    // electron-main (`main-app.cjs`) ignores `notModified` and requires `typeof T.config === "string"`.
    // Even when `previousResponseHash` matches `responseHash`, `config` MUST still be returned in full!
    const cachedPollRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.AnalyticsService/BootstrapStatsig",
      {
        operatingSystem: "linux",
        previousResponseHash: firstRes.data.responseHash,
      },
    );
    assert.equal(cachedPollRes.status, 200);
    assert.equal(typeof cachedPollRes.data.config, "string");
    assert.ok(
      cachedPollRes.data.config.length > 1000,
      "BootstrapStatsig with matching previousResponseHash must NEVER return empty/omitted config",
    );
    assert.equal(Boolean(cachedPollRes.data.notModified), false);
    assert.equal(cachedPollRes.data.responseHash, firstRes.data.responseHash);

    const parsed = JSON.parse(cachedPollRes.data.config) as Record<string, any>;
    assert.equal(parsed.has_updates, true);
    assert.equal(parsed.hash_used, "djb2");
    assert.equal(typeof parsed.time, "number");
    assert.deepEqual(parsed.user, { userID: "1" });
    assert.deepEqual(parsed.evaluated_keys, { userID: "1" });
    assert.deepEqual(parsed.layer_configs, {});
    assert.deepEqual(parsed.param_stores, {});
    assert.deepEqual(parsed.sdkParams, {});
    assert.deepEqual(parsed.sdkInfo, {
      sdkType: "statsig-server-core-node",
      sdkVersion: "0.1.0",
    });

    // Authenticated tenant call binds `user.userID` & `evaluated_keys.userID` to caller's userId
    const tenantBStatsig = await callConnectJson(
      baseUrl,
      "aiserver.v1.AnalyticsService/BootstrapStatsig",
      {},
      tenantBToken,
    );
    assert.equal(tenantBStatsig.status, 200);
    const tenantBParsed = JSON.parse(tenantBStatsig.data.config) as Record<string, any>;
    assert.deepEqual(tenantBParsed.user, { userID: "202" });
    assert.deepEqual(tenantBParsed.evaluated_keys, { userID: "202" });

    // 1C. Critical live avatar animation, Roster V2, foreground unpark, and MCP/CUA gates
    const fg = parsed.feature_gates as Record<string, any>;
    assert.equal(fg["2620879605"]?.value, true, "grok_bot_avatar_motion_states must be true");
    assert.equal(fg["2507283125"]?.value, true, "sand_roster_v2 must be true");
    assert.equal(fg["1172462860"]?.value, false, "sand_desktop_present_park must be false");
    assert.equal(fg["567148561"]?.value, true, "grok_bot_mcp_desktop_stdio must be true");

    const requiredGateExpectations: Readonly<Record<string, boolean>> = {
      grok_bot_avatar_motion_states: true,
      sand_roster_v2: true,
      sand_grok_main_agent: true,
      sand_transcript_server_tail: true,
      sand_user_form: true,
      sand_widget_v0: true,
      sand_desktop_away_park: true,
      sand_desktop_present_park: false,
      grok_bot_mcp_desktop_stdio: true,
      sand_mcp_apps: true,
      sand_mcp_allow_reads: true,
      sand_enable_local_cua: true,
    };
    for (const [gateName, expected] of Object.entries(requiredGateExpectations)) {
      const h = statsigDjb2Hash(gateName);
      const entry = fg[h];
      assert.ok(entry, `Missing feature gate "${gateName}" (djb2=${h})`);
      assert.equal(entry.name, h);
      assert.equal(entry.value, expected, `Unexpected value for gate "${gateName}"`);
      assert.equal(entry.rule_id, "default");
      assert.equal(entry.id_type, "userID");
      assert.deepEqual(entry.secondary_exposures, []);
    }

    // All *_kill_switch gates must be forced false (even if caller passes true in featureGateOverrides)
    assert.ok(STATSIG_KILL_SWITCH_GATE_NAMES.length >= 20);
    for (const ksName of Object.keys(DEFAULT_STATSIG_FEATURE_GATES).filter((k) =>
      k.includes("kill_switch"),
    )) {
      const h = statsigDjb2Hash(ksName);
      assert.equal(fg[h]?.value, false, `Kill switch "${ksName}" must be false`);
    }
    const forcedKillSwitchCheck = JSON.parse(
      buildStatsigBootstrapResponse({
        featureGateOverrides: { sand_system_proxy_auto_kill_switch: true },
      }).config,
    );
    assert.equal(
      forcedKillSwitchCheck.feature_gates[statsigDjb2Hash("sand_system_proxy_auto_kill_switch")]
        .value,
      false,
    );

    // Validate dynamic_configs wire shape
    const dc = parsed.dynamic_configs as Record<string, any>;
    assert.equal(Object.keys(dc).length, 23);
    for (const entry of Object.values(dc)) {
      assert.equal(typeof entry.name, "string");
      assert.equal(typeof entry.value, "object");
      assert.notEqual(entry.value, null);
      assert.equal(Array.isArray(entry.value), false);
      assert.equal(entry.rule_id, "default");
      assert.equal(entry.group, "default");
      assert.equal(entry.is_device_based, false);
      assert.equal(entry.id_type, "userID");
      assert.deepEqual(entry.secondary_exposures, []);
    }

    // 1D. Zero PII / email / token / IP / REDACTED leak check on wire output & source file
    const rawConfigStr = cachedPollRes.data.config as string;
    const sourceFileStr = fs.readFileSync(
      new URL("../src/ogbs/edge/statsig-bootstrap-data.ts", import.meta.url),
      "utf8",
    );
    for (const target of [rawConfigStr, sourceFileStr]) {
      assert.equal(target.includes("[REDACTED]"), false, "Must not contain [REDACTED] placeholders");
      assert.equal(
        /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(target),
        false,
        "Must not leak any email address",
      );
      assert.equal(
        /\b(?:pk|sk)\.[A-Za-z0-9_-]{16,}\b/.test(target),
        false,
        "Must not leak Mapbox/Stripe tokens",
      );
      assert.equal(/\bAIza[0-9A-Za-z_-]{20,}\b/.test(target), false, "Must not leak Google API keys");
      assert.equal(
        /\b(?:\d{1,3}\.){3}\d{1,3}\b/.test(target),
        false,
        "Must not leak IPv4 addresses",
      );
    }
  });

  it("2. [P2-1] rejects '..' substrings in agentId/roomId and unconditionally validates legacyAgentId even when agentId is valid", async () => {
    for (const badId of ["foo..bar", "..hidden", "trailing..", "../escape", "sub\\path"]) {
      const badAgentRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { agentId: badId, name: "BadAgent" },
        tenantAToken,
      );
      assert.equal(badAgentRes.status, 400, `Expected 400 for invalid agentId "${badId}"`);

      const validAgentId = crypto.randomUUID();
      const badLegacyWithValidAgentRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          agentId: validAgentId,
          legacyAgentId: badId,
          name: "ValidAgentWithBadLegacy",
        },
        tenantAToken,
      );
      assert.equal(
        badLegacyWithValidAgentRes.status,
        400,
        `Expected 400 for invalid legacyAgentId "${badId}" even when agentId is valid`,
      );
      const tm = service!.host.sandHost.transcript as any;
      assert.equal(
        Boolean(tm.sessionStore.agentExists(validAgentId)),
        false,
        "Rejected legacyAgentId request must not create agent on disk",
      );

      const badRoomRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        { agentId: badId, name: "BadRoom", memberAgentIds: [] },
        tenantAToken,
      );
      assert.equal(badRoomRes.status, 400, `Expected 400 for invalid roomId "${badId}"`);
    }
  });

  it("3. [P1-1] & [P1-2] enforce cross-tenant 403 and same-tenant 409 on handleCreateAgent legacyAgentId collisions and CreateGrokBotRoom reverse-legacy collisions", async () => {
    const botA1 = "a1000000-0000-4000-8000-000000000001";
    const legA1 = "tenant-a-legacy-alpha";
    const botA2 = "a2000000-0000-4000-8000-000000000002";
    const legA2 = "tenant-a-legacy-beta";
    const botA3NoLeg = "a3000000-0000-4000-8000-000000000003";

    const botB1 = "b1000000-0000-4000-8000-000000000001";
    const legB1 = "tenant-b-legacy-alpha";
    const botB2NoLeg = "b2000000-0000-4000-8000-000000000002";

    assert.equal(
      (
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { agentId: botA1, legacyAgentId: legA1, name: "BotA1" },
          tenantAToken,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { agentId: botA2, legacyAgentId: legA2, name: "BotA2" },
          tenantAToken,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { agentId: botA3NoLeg, name: "BotA3NoLeg" },
          tenantAToken,
        )
      ).status,
      200,
    );

    assert.equal(
      (
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { agentId: botB1, legacyAgentId: legB1, name: "BotB1" },
          tenantBToken,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { agentId: botB2NoLeg, name: "BotB2NoLeg" },
          tenantBToken,
        )
      ).status,
      200,
    );

    // [P1-1] Existing agentId + cross-tenant legacyAgentId -> 403 PermissionDenied
    const crossTenantByLegacyMap = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { agentId: botA1, legacyAgentId: legB1, name: "BotA1" },
      tenantAToken,
    );
    assert.equal(crossTenantByLegacyMap.status, 403);

    // [P1-1] Existing agentId (without legacyAgentId) + Tenant B's primary agentId passed as legacyAgentId -> 403
    const crossTenantByPrimaryIdAsLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { agentId: botA3NoLeg, legacyAgentId: botB2NoLeg, name: "BotA3NoLeg" },
      tenantAToken,
    );
    assert.equal(crossTenantByPrimaryIdAsLegacy.status, 403);

    // [P1-1] Existing agentId + same-tenant DIFFERENT bot's legacyAgentId -> 409 AlreadyExists
    const sameTenantByLegacyMap = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { agentId: botA1, legacyAgentId: legA2, name: "BotA1" },
      tenantAToken,
    );
    assert.equal(sameTenantByLegacyMap.status, 409);

    // [P1-1] Existing agentId + same-tenant DIFFERENT bot's primary agentId passed as legacyAgentId -> 409 AlreadyExists
    const sameTenantByPrimaryIdAsLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { agentId: botA3NoLeg, legacyAgentId: botA2, name: "BotA3NoLeg" },
      tenantAToken,
    );
    assert.equal(sameTenantByPrimaryIdAsLegacy.status, 409);

    // Idempotent retry with matching (botA1, legA1) still returns 200
    const idempotentSamePair = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { agentId: botA1, legacyAgentId: legA1, name: "BotA1" },
      tenantAToken,
    );
    assert.equal(idempotentSamePair.status, 200);
    assert.equal(idempotentSamePair.data.agent.id, botA1);

    // [P1-2] CreateGrokBotRoom with requestedRoomId matching another tenant's legacyAgentId -> 403
    const roomCrossTenantLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        agentId: legB1,
        name: "CrossTenantLegacyRoom",
        memberAgentIds: [botA1, botA2],
      },
      tenantAToken,
    );
    assert.equal(roomCrossTenantLegacy.status, 403);

    // [P1-2] CreateGrokBotRoom with requestedRoomId matching own tenant's legacyAgentId -> 409
    const roomSameTenantLegacy = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        agentId: legA1,
        name: "SameTenantLegacyRoom",
        memberAgentIds: [botA1, botA2],
      },
      tenantAToken,
    );
    assert.equal(roomSameTenantLegacy.status, 409);
  });

  it("4. [P1-3] /box-gateway/<worker_id>/api/setScreenSeat enforces cross-tenant 403 RBAC while returning 200 false for official Take control ({ boxId: ownAgentId, id: '+control:<randomUuid>' })", async () => {
    const ownAgentA = "a1000000-0000-4000-8000-000000000001";
    const ownAgentB = "b1000000-0000-4000-8000-000000000001";
    const legB1 = "tenant-b-legacy-alpha";

    const workerA = service!.workerPool.resolveWorkerForAgent(ownAgentA, 1);
    const workerB = service!.workerPool.resolveWorkerForAgent(ownAgentB, 202);
    assert.ok(workerA, "Tenant A must have an assigned worker");
    assert.ok(workerB, "Tenant B must have an assigned worker");

    const gwUrlA = `${baseUrl}/box-gateway/${workerA.workerId}/api/setScreenSeat`;
    const headersA = {
      Authorization: `Bearer ${tenantAToken}`,
      "Content-Type": "application/json",
    };

    // 4A. Legitimate official Grok Bot 1.17.0 `Take control` request -> 200 `false` (uncontested)
    const randomSeatUuid = crypto.randomUUID();
    const takeControlRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        boxId: ownAgentA,
        id: `+control:${randomSeatUuid}`,
      }),
    });
    assert.equal(takeControlRes.status, 200);
    assert.equal(await takeControlRes.json(), false);

    const inProcGw = (service!.httpServer.getBoxProxy() as any).getInProcessGateway();
    assert.ok(inProcGw);
    const activeSeats = inProcGw.getActiveScreenSeats(workerA.workerId);
    assert.equal(activeSeats.length, 1);
    assert.equal(activeSeats[0].kind, "control");
    assert.equal(activeSeats[0].reservationId, randomSeatUuid);
    assert.equal(activeSeats[0].boxId, ownAgentA);

    // Release seat -> 200 `false`
    const releaseControlRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        boxId: ownAgentA,
        id: `-control:${randomSeatUuid}`,
      }),
    });
    assert.equal(releaseControlRes.status, 200);
    assert.equal(await releaseControlRes.json(), false);
    assert.equal(inProcGw.getActiveScreenSeats(workerA.workerId).length, 0);

    // 4B. Cross-tenant `boxId` -> 403 Forbidden
    const crossBoxIdRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        boxId: ownAgentB,
        id: `+control:${crypto.randomUUID()}`,
      }),
    });
    assert.equal(crossBoxIdRes.status, 403);

    // Cross-tenant legacyAgentId in `boxId` -> 403 Forbidden
    const crossLegacyBoxIdRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        boxId: legB1,
        id: `+control:${crypto.randomUUID()}`,
      }),
    });
    assert.equal(crossLegacyBoxIdRes.status, 403);

    // 4C. Cross-tenant `id` without `boxId` (`{ id: otherAgentId }` & `{ id: "+interactive:<otherAgentId>" }`) -> 403
    const crossDirectIdRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ id: ownAgentB }),
    });
    assert.equal(crossDirectIdRes.status, 403);

    const crossPrefixedIdRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ id: `+interactive:${ownAgentB}` }),
    });
    assert.equal(crossPrefixedIdRes.status, 403);

    // 4D. Own `boxId` paired with another tenant's agentId inside `id` -> 403
    const crossMixedIdRes = await fetch(gwUrlA, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({
        boxId: ownAgentA,
        id: `+control:${ownAgentB}`,
      }),
    });
    assert.equal(crossMixedIdRes.status, 403);
  });
});
