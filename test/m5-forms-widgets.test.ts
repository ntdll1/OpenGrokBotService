/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { HttpEdgeServer } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import {
  FORBIDDEN_HIDDEN_CARD_ID_PREFIX,
  GROK_BOT_USER_FORM_CLIENT_PLATFORM_DESKTOP,
  GROK_BOT_USER_FORM_DISMISS_MODE_DISMISSED,
  GROK_BOT_USER_FORM_DISMISS_MODE_ESCALATED,
  GROK_BOT_USER_FORM_VAULT_TARGET_AGENT,
  GROK_BOT_USER_FORM_VAULT_TARGET_PERSONAL,
  REGISTERED_FORMS_WIDGETS_METHODS,
  USER_FORM_REFUSAL_FAILURE_CODE,
  assertValidCardEntryId,
  createFormsWidgetsCardTools,
  createSandUserFormTranscriptEntry,
  createSandWidgetTranscriptEntry,
  isModeAStructuredUserForm,
  isSecretUserFormField,
  normalizeSandWidgetPayload,
  normalizeUserFormRequestPayload,
  registerFormsWidgetsController,
  type BrowserFormFillFieldInput,
  type BrowserFormFillResult,
  type ContinuationWakeRequest,
  type MutableConnectRpcDispatcher,
  type VaultSavedEntry,
  type VaultSecretEntry,
} from "../src/ogbs/edge/forms-widgets-controller.ts";
import {
  PkceAuthController,
  type AuthenticatedPrincipal,
} from "../src/ogbs/edge/pkce-auth-controller.ts";
import {
  bootOpenGrokBotService,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectCodec,
  ConnectEnvelopeDecoder,
  ConnectRpcError,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import { WatchGrokBotTranscriptsHub } from "../src/ogbs/transcript-watch/watch-transcripts-hub.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKTREE_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_REL = "artifacts/screenshots/v0.5.0/m5-i1-grokbot-117-forms-widgets.png";
const WORKTREE_SCREENSHOT_PATH = path.join(WORKTREE_ROOT, SCREENSHOT_REL);
const MAIN_REPO_SCREENSHOT_PATH = path.join(MAIN_REPO_ROOT, SCREENSHOT_REL);

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const ADMIN_PASSWORD = "m5-i1-forms-widgets-test-secret";
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 50,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  const desc = typeof label === "function" ? label() : label;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${desc}`);
}

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || pid <= 0) {
    return;
  }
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

async function allocateHighLoopbackPort(): Promise<number> {
  for (let candidate = 25200; candidate <= 29800; candidate++) {
    if (FORBIDDEN_HOST_PORTS.has(candidate)) {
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
      return candidate;
    }
  }
  throw new Error("No free loopback port available in 25200..29800");
}

function makePkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function mintAccessTokenViaPkce(
  baseUrl: string,
  adminPassword: string,
): Promise<string> {
  const { verifier, challenge } = makePkcePair();
  const uuid = crypto.randomUUID();
  const loginGet = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(loginGet.status, 200);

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
  const pollJson = (await pollRes.json()) as { accessToken?: string };
  assert.ok(pollJson.accessToken && pollJson.accessToken.length > 10);
  return pollJson.accessToken;
}

async function callConnectJson(
  baseUrl: string,
  procedure: string,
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
  const res = await fetch(`${baseUrl}/${procedure}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { rawText: text };
  }
  return { status: res.status, data };
}

async function callConnectProto(
  baseUrl: string,
  procedure: string,
  reqTypeName: string,
  resTypeName: string,
  payload: Record<string, unknown>,
  bearerToken?: string,
): Promise<{ status: number; message?: any; errorJson?: any }> {
  const ReqType = lookupMessageType(reqTypeName);
  const ResType = lookupMessageType(resTypeName);
  assert.ok(ReqType && ResType, `Missing descriptors for ${reqTypeName} / ${resTypeName}`);

  const bin = new ReqType(payload as any).toBinary();
  const headers: Record<string, string> = {
    "Content-Type": "application/proto",
    "Connect-Protocol-Version": "1",
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  const res = await fetch(`${baseUrl}/${procedure}`, {
    method: "POST",
    headers,
    body: bin,
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 200) {
    let errorJson: any = {};
    try {
      errorJson = JSON.parse(utf8Decoder.decode(buf));
    } catch {
      errorJson = { raw: utf8Decoder.decode(buf) };
    }
    return { status: res.status, errorJson };
  }
  return { status: res.status, message: ResType.fromBinary(buf) };
}

interface DecodedLedgerEntry {
  readonly seq: bigint;
  readonly updatedSeq: bigint;
  readonly entryId: string;
  readonly entryKind: string;
  readonly body: Record<string, any>;
}

function readLedgerEntriesAsc(
  ledgerDb: ServerTranscriptLedgerDb,
  agentId: string,
  sessionId = "",
): DecodedLedgerEntry[] {
  const page = ledgerDb.listTranscriptEntries({ agentId, sessionId, limit: 200 });
  return [...page.entries]
    .reverse()
    .map((row) => ({
      seq: row.seq,
      updatedSeq: row.updatedSeq,
      entryId: row.entryId,
      entryKind: row.entryKind,
      body: JSON.parse(utf8Decoder.decode(row.body)) as Record<string, any>,
    }));
}

async function openWatchStream(
  baseUrl: string,
  bearerToken: string,
  agentId: string,
): Promise<{
  frames: Array<{ caseName: string; entries: DecodedLedgerEntry[] }>;
  close: () => Promise<void>;
}> {
  const ReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
  const FrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
  assert.ok(ReqType && FrameType, "Missing WatchGrokBotTranscripts descriptors");

  const msgBytes = new ReqType({
    cursors: [{ agentId, sessionId: "", generation: 1, afterUpdatedSeq: 0n }],
  } as any).toBinary();
  const envelope = Buffer.alloc(5 + msgBytes.byteLength);
  envelope.writeUInt8(0, 0);
  envelope.writeUInt32BE(msgBytes.byteLength, 1);
  Buffer.from(msgBytes).copy(envelope, 5);

  const ac = new AbortController();
  const res = await fetch(
    `${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Protocol-Version": "1",
        Authorization: `Bearer ${bearerToken}`,
      },
      body: envelope,
      signal: ac.signal,
    },
  );
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const frames: Array<{ caseName: string; entries: DecodedLedgerEntry[] }> = [];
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
          const decoded = FrameType.fromBinary(rawBytes) as any;
          const caseName = String(decoded.frame?.case ?? "unknown");
          const rawEntries =
            caseName === "rows" || caseName === "initialBatch"
              ? (decoded.frame?.value?.entries ?? [])
              : [];
          const entries: DecodedLedgerEntry[] = rawEntries.map((e: any) => ({
            seq: BigInt(e.seq ?? 0),
            updatedSeq: BigInt(e.updatedSeq ?? 0),
            entryId: String(e.entryId ?? ""),
            entryKind: String(e.entryKind ?? ""),
            body:
              e.body && e.body.byteLength > 0
                ? (JSON.parse(utf8Decoder.decode(e.body)) as Record<string, any>)
                : {},
          }));
          frames.push({ caseName, entries });
        }
      }
    } catch {
      // Closed via AbortController
    }
  })();

  return {
    frames,
    async close() {
      ac.abort();
      await pump.catch(() => {});
    },
  };
}

// ============================================================================
// M5-I1 Standalone & Real Grok Bot 1.17.0 E2E Test Suite
// ============================================================================

describe("M5-I1: UserForm & Widget Cards Modular Controller + Real Grok Bot 1.17.0 UI", () => {
  let tmpDir: string;
  let auth: PkceAuthController;
  let ledgerDb: ServerTranscriptLedgerDb;
  let watchHub: WatchGrokBotTranscriptsHub;
  let httpServer: HttpEdgeServer;
  let baseUrl: string;
  let tenantAToken: string;

  const TENANT_B_BEARER = "test-tenant-b-token";
  const TENANT_B_PRINCIPAL: AuthenticatedPrincipal = {
    userId: 2,
    authId: "github|user_02TENANTB00000000000000",
    email: "tenant-b@local.internal",
    sub: "github|user_02TENANTB00000000000000",
  };

  const agentOwners = new Map<string, string>();
  const groupRooms = new Set<string>();
  const capturedWakes: ContinuationWakeRequest[] = [];
  const savedVaultFields: VaultSavedEntry[] = [];
  const savedVaultSecrets: VaultSecretEntry[] = [];

  let wakeDelayMs = 0;
  let vaultDelayMs = 0;
  let customBrowserFillImpl:
    | ((params: {
        readonly agentId: string;
        readonly values: ReadonlyArray<BrowserFormFillFieldInput>;
        readonly consentedHost?: string;
        readonly submitAfterFill: boolean;
      }) => Promise<BrowserFormFillResult>)
    | undefined;
  let browserFillerEnabled = true;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i1-unit-"));
    const port = await allocateHighLoopbackPort();
    const config = loadOpenGrokBotConfig({
      DATA_DIR: tmpDir,
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: String(port),
      PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      SANDBOX_ENABLED: "false",
    });

    auth = new PkceAuthController(config);
    ledgerDb = new ServerTranscriptLedgerDb({ dataDir: tmpDir });
    watchHub = new WatchGrokBotTranscriptsHub({ ledger: ledgerDb, heartbeatIntervalMs: 15_000 });

    const dispatcher: MutableConnectRpcDispatcher = {
      unary: {},
      serverStream: {
        "aiserver.v1.GrokBotService/WatchGrokBotTranscripts": async (req, writer, ctx) => {
          const p = auth.authenticateRequest(ctx.req);
          if (!p) {
            throw ConnectRpcError.unauthenticated("missing bearer");
          }
          await watchHub.handleWatchStream(req as any, writer as any, ctx);
        },
      },
      implementedReadMethods: new Set<string>(),
    };

    const authenticateWithMultiTenantSupport = (req: any): AuthenticatedPrincipal | null | undefined => {
      const hdr = typeof req.headers?.authorization === "string" ? req.headers.authorization : "";
      if (hdr === `Bearer ${TENANT_B_BEARER}`) {
        return TENANT_B_PRINCIPAL;
      }
      return auth.authenticateRequest(req);
    };

    const handle = registerFormsWidgetsController(dispatcher, {
      ledgerDb,
      authenticateRequest: authenticateWithMultiTenantSupport,
      authorizeAgentAccess: async (agentId, principal) => {
        const ownerSub = agentOwners.get(agentId);
        if (!ownerSub) {
          throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
        }
        if (ownerSub !== principal.sub) {
          throw ConnectRpcError.permissionDenied(`tenant ${principal.sub} cannot access ${agentId}`);
        }
        return { isGroupRoom: groupRooms.has(agentId) };
      },
      wakePort: {
        async dispatchWake(req) {
          capturedWakes.push(req);
          if (wakeDelayMs > 0) {
            await sleep(wakeDelayMs);
          }
        },
      },
      browserFormFiller: {
        async fill(params) {
          if (!browserFillerEnabled) {
            const kinds: Record<string, string> = {};
            for (const item of params.values) {
              kinds[item.field.id] = "driver_unavailable";
            }
            return {
              outcomes: params.values.map((v) => ({
                id: v.field.id,
                filled: false,
                fillFailed: true,
              })),
              fillFailureKinds: kinds,
            };
          }
          if (customBrowserFillImpl) {
            return await customBrowserFillImpl(params);
          }
          return {
            outcomes: params.values.map((v) => ({
              id: v.field.id,
              filled: true,
            })),
            ...(params.submitAfterFill
              ? { submit: { attempted: true, succeeded: true } }
              : {}),
          };
        },
      },
      vaultPort: {
        async saveSubmittedFields(entries) {
          if (vaultDelayMs > 0) {
            await sleep(vaultDelayMs);
          }
          savedVaultFields.push(...entries);
        },
        async saveSecretFields(entries) {
          if (vaultDelayMs > 0) {
            await sleep(vaultDelayMs);
          }
          savedVaultSecrets.push(...entries);
          const out: Record<string, "stored" | "replaced"> = {};
          for (const e of entries) {
            out[e.fieldId] = "stored";
          }
          return out;
        },
      },
    });

    assert.deepEqual(handle.registeredMethods, REGISTERED_FORMS_WIDGETS_METHODS);

    httpServer = new HttpEdgeServer({
      config,
      auth,
      codec: new ConnectCodec(),
      dispatcher,
    });
    await httpServer.listen();
    baseUrl = httpServer.listenUrl;
    tenantAToken = await mintAccessTokenViaPkce(baseUrl, ADMIN_PASSWORD);
  });

  after(async () => {
    await httpServer?.close();
    await watchHub?.close();
    ledgerDb?.close();
    auth?.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("1. enforces payload normalization invariants, blocks phone-call-question: prefix, enforces 401/403/404 RBAC across all 4 RPCs, and prevents TOCTOU double-submits via inFlightLatches", async () => {
    // 1A. Widget payload normalizer (single-step + multi-step missing top-level prompt/options fallback)
    const singleWidget = normalizeSandWidgetPayload({
      prompt: "  Choose deployment lane  ",
      helpText: "  Applies to staging first  ",
      options: ["Canary", { label: " Blue-Green ", value: "bg", style: "primary" }],
      multiSelect: false,
      allowCustom: true,
    });
    assert.equal(singleWidget.prompt, "Choose deployment lane");
    assert.equal(singleWidget.helpText, "Applies to staging first");
    assert.equal(singleWidget.options.length, 2);
    assert.deepEqual(singleWidget.options[0], { label: "Canary", value: "Canary" });
    assert.deepEqual(singleWidget.options[1], {
      label: "Blue-Green",
      value: "bg",
      style: "primary",
    });
    assert.equal(singleWidget.allowCustom, true);

    // Multi-step wizard without top-level prompt/options must auto-mirror steps[0] so 1.17.0 `cR()` resolves cleanly
    const wizardWidget = normalizeSandWidgetPayload({
      steps: [
        { prompt: "Step 1: Select region", options: ["us-west-2", "eu-central-1"] },
        { prompt: "Step 2: Select tier", options: ["standard", "enterprise"], multiSelect: true },
      ],
    });
    assert.equal(wizardWidget.prompt, "Step 1: Select region");
    assert.equal(wizardWidget.options.length, 2);
    assert.equal(wizardWidget.steps?.length, 2);

    assert.throws(() => normalizeSandWidgetPayload({ prompt: "   ", options: ["A"] }), /prompt/);
    assert.throws(() => normalizeSandWidgetPayload({ prompt: "Ok", options: [] }), /options/);
    assert.throws(
      () =>
        normalizeSandWidgetPayload({
          prompt: "Too many",
          options: ["1", "2", "3", "4", "5", "6", "7"],
        }),
      /maximum of 6/,
    );

    // 1B. UserForm payload normalizer (MCP description -> instruction, bare select options, secret inference)
    const normalizedForm = normalizeUserFormRequestPayload({
      title: "  Cloud Access Setup  ",
      description: "  Provide deployment preferences  ",
      fields: [
        { id: "env", label: "Environment", type: "select", options: ["staging", "prod"], required: true },
        { id: "notify", label: "Notify Slack", type: "boolean" },
        { id: "api_pw", label: "Service Password", type: "password", extraKey: "must_be_dropped" },
      ],
    });
    assert.equal(normalizedForm.title, "Cloud Access Setup");
    assert.equal(normalizedForm.instruction, "Provide deployment preferences");
    assert.equal(normalizedForm.reason, "other");
    assert.deepEqual(normalizedForm.fields[0]?.options, [
      { label: "staging", value: "staging" },
      { label: "prod", value: "prod" },
    ]);
    assert.equal(normalizedForm.fields[1]?.type, "checkbox");
    assert.equal(normalizedForm.fields[2]?.secret, true);
    assert.equal(normalizedForm.fields[2]?.extraKey, undefined);
    assert.equal(isSecretUserFormField(normalizedForm.fields[2]!), true);
    assert.equal(isModeAStructuredUserForm(normalizedForm), false);

    // Omitted instruction & description must still produce `instruction: ""` (never undefined)
    const emptyInstructionForm = normalizeUserFormRequestPayload({
      title: "Minimal Form",
      fields: [{ id: "note", label: "Note" }],
    });
    assert.equal(typeof emptyInstructionForm.instruction, "string");
    assert.equal(emptyInstructionForm.instruction, "");

    // Forbidden `phone-call-question:` prefix trap rejection
    assert.throws(
      () => assertValidCardEntryId(`${FORBIDDEN_HIDDEN_CARD_ID_PREFIX}abc`),
      /phone-call-question:/,
    );
    assert.throws(
      () =>
        createSandUserFormTranscriptEntry({
          id: "phone-call-question:123",
          formRequest: emptyInstructionForm,
        }),
      /phone-call-question:/,
    );
    assert.throws(
      () =>
        createSandWidgetTranscriptEntry({
          id: "PHONE-CALL-QUESTION:999",
          widget: singleWidget,
        }),
      /phone-call-question:/,
    );

    // 1C. Mountable MCP / Turn Tool Factory verification
    const ownerSub = auth.getDefaultOwnerProfile().authId;
    const agentA = "agent_t1_tenant_a";
    agentOwners.set(agentA, ownerSub);

    const cardTools = createFormsWidgetsCardTools({ ledgerDb });
    assert.equal(cardTools.mcpToolDefinitions.length, 2);

    const mcpWidgetOut = await cardTools.executeMcpTool(
      "SendMessage",
      {
        type: "widget",
        widget: {
          prompt: "Approve schema migration?",
          options: ["Approve", "Reject"],
        },
      },
      { agentId: agentA, entryId: "entry_t1_widget_1" },
    );
    assert.equal(mcpWidgetOut.entryId, "entry_t1_widget_1");

    const mcpFormOut = await cardTools.executeMcpTool(
      "RequestUserForm",
      {
        title: "Migration Tag",
        fields: [{ id: "tag", label: "Tag", type: "text", required: true }],
      },
      { agentId: agentA, entryId: "entry_t1_form_1" },
    );
    assert.equal(mcpFormOut.entryId, "entry_t1_form_1");

    // 1D. 401 Unauthenticated, 403 Cross-Tenant RBAC, 404 Not Found, and 400 InvalidArgument across all 4 RPCs
    const rpcSpecs = [
      {
        proc: "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        reqType: "aiserver.v1.RespondGrokBotWidgetRequest",
        resType: "aiserver.v1.RespondGrokBotWidgetResponse",
        body: { agentId: agentA, entryId: "entry_t1_widget_1", value: "Approve" },
      },
      {
        proc: "aiserver.v1.GrokBotService/DismissGrokBotWidget",
        reqType: "aiserver.v1.DismissGrokBotWidgetRequest",
        resType: "aiserver.v1.DismissGrokBotWidgetResponse",
        body: { agentId: agentA, entryId: "entry_t1_widget_1" },
      },
      {
        proc: "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
        reqType: "aiserver.v1.SubmitGrokBotUserFormRequest",
        resType: "aiserver.v1.SubmitGrokBotUserFormResponse",
        body: { agentId: agentA, entryId: "entry_t1_form_1", values: { tag: "v1" } },
      },
      {
        proc: "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
        reqType: "aiserver.v1.DismissGrokBotUserFormRequest",
        resType: "aiserver.v1.DismissGrokBotUserFormResponse",
        body: {
          agentId: agentA,
          entryId: "entry_t1_form_1",
          mode: GROK_BOT_USER_FORM_DISMISS_MODE_DISMISSED,
        },
      },
    ] as const;

    for (const spec of rpcSpecs) {
      // Missing token -> 401
      const noAuth = await callConnectJson(baseUrl, spec.proc, spec.body);
      assert.equal(noAuth.status, 401, `Expected 401 without token on ${spec.proc}`);

      // Forged token -> 401 (binary application/proto)
      const forgedProto = await callConnectProto(
        baseUrl,
        spec.proc,
        spec.reqType,
        spec.resType,
        spec.body,
        "forged.jwt.token",
      );
      assert.equal(forgedProto.status, 401, `Expected 401 forged proto token on ${spec.proc}`);

      // Valid Tenant B token accessing Tenant A's agent -> 403 PermissionDenied
      const crossTenant = await callConnectJson(baseUrl, spec.proc, spec.body, TENANT_B_BEARER);
      assert.equal(crossTenant.status, 403, `Expected 403 cross-tenant RBAC on ${spec.proc}`);

      // Unknown agent -> 404 NotFound
      const unknownAgent = await callConnectJson(
        baseUrl,
        spec.proc,
        { ...spec.body, agentId: "agent_does_not_exist" },
        tenantAToken,
      );
      assert.equal(unknownAgent.status, 404, `Expected 404 unknown agent on ${spec.proc}`);

      // Empty entryId -> 400 InvalidArgument
      const badArgs = await callConnectJson(
        baseUrl,
        spec.proc,
        { ...spec.body, entryId: "  " },
        tenantAToken,
      );
      assert.equal(badArgs.status, 400, `Expected 400 empty entryId on ${spec.proc}`);
    }

    // Verify neither card was mutated by any unauthorized attempt
    const rowsBeforeRace = readLedgerEntriesAsc(ledgerDb, agentA);
    assert.equal(rowsBeforeRace.find((r) => r.entryId === "entry_t1_widget_1")?.body.respondedValue, undefined);
    assert.equal(rowsBeforeRace.find((r) => r.entryId === "entry_t1_form_1")?.body.formResolution, undefined);

    // 1E. `inFlightLatches` Concurrent Double-Submit Race Protection (Widget & UserForm)
    capturedWakes.length = 0;
    const concurrentWidgetResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/RespondGrokBotWidget",
          {
            agentId: agentA,
            entryId: "entry_t1_widget_1",
            value: idx === 0 ? "Approve" : "Reject",
          },
          tenantAToken,
        ),
      ),
    );
    const widgetAcceptedCount = concurrentWidgetResults.filter((r) => r.data.accepted === true).length;
    const widgetRejectedCount = concurrentWidgetResults.filter((r) => Boolean(r.data.accepted) === false).length;
    assert.equal(widgetAcceptedCount, 1, "Exactly 1 concurrent RespondGrokBotWidget must win the latch");
    assert.equal(widgetRejectedCount, 4, "Remaining 4 concurrent RespondGrokBotWidget calls must return accepted:false");
    assert.equal(capturedWakes.length, 1, "Continuation wake must fire only once under concurrent widget race");

    capturedWakes.length = 0;
    vaultDelayMs = 25;
    try {
      const concurrentFormResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
            {
              agentId: agentA,
              entryId: "entry_t1_form_1",
              values: { tag: `v1.0.${idx}` },
              saveToVault: true,
            },
            tenantAToken,
          ),
        ),
      );
      const formAcceptedCount = concurrentFormResults.filter((r) => r.data.accepted === true).length;
      const formRejectedCount = concurrentFormResults.filter((r) => Boolean(r.data.accepted) === false).length;
      assert.equal(formAcceptedCount, 1, "Exactly 1 concurrent SubmitGrokBotUserForm must win the latch");
      assert.equal(formRejectedCount, 4, "Remaining 4 concurrent SubmitGrokBotUserForm calls must return accepted:false");
      assert.equal(capturedWakes.length, 1, "Continuation wake must fire only once under concurrent form race");
    } finally {
      vaultDelayMs = 0;
    }
  });

  it("2. executes full Widget state machine (single-step, multi-step wizard, 1:1 vs multi-bot Room echo, dismissOnMoveOn, DismissGrokBotWidget, stale rollback, and non-blocking wake)", async () => {
    const ownerSub = auth.getDefaultOwnerProfile().authId;
    const dmAgent = "agent_t2_dm";
    const roomAgent = "room_t2_group";
    agentOwners.set(dmAgent, ownerSub);
    agentOwners.set(roomAgent, ownerSub);
    groupRooms.add(roomAgent);

    const cardTools = createFormsWidgetsCardTools({ ledgerDb });
    const watch = await openWatchStream(baseUrl, tenantAToken, dmAgent);

    try {
      // 2A. 1:1 Multi-Step Wizard Widget (`steps.length >= 2`) + non-blocking slow wake check
      const { record: wizardInitial } = await cardTools.emitWidgetCard({
        agentId: dmAgent,
        entryId: "widget_dm_wizard",
        widget: {
          prompt: "Release Rollout Wizard",
          steps: [
            { prompt: "Select traffic slice", options: ["10% Canary", "50% Split"] },
            { prompt: "Select rollback trigger", options: ["Error > 1%", "p99 > 500ms"], multiSelect: true },
          ],
        },
      });
      // Simulate pre-existing `widgetSkipped: true` to confirm respond clears it
      ledgerDb.appendOrUpdateEntry({
        agentId: dmAgent,
        entryId: "widget_dm_wizard",
        entryKind: "send-message",
        seq: wizardInitial.seq,
        body: {
          ...JSON.parse(utf8Decoder.decode(wizardInitial.body)),
          widgetSkipped: true,
        },
      });

      capturedWakes.length = 0;
      wakeDelayMs = 450; // Prove unary RPC returns immediately without waiting 450ms for wake turn
      const multiStepAnswer =
        "Select traffic slice\n10% Canary\n\nSelect rollback trigger\nError > 1%\np99 > 500ms";
      const t0 = Date.now();
      const protoRespond = await callConnectProto(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        "aiserver.v1.RespondGrokBotWidgetRequest",
        "aiserver.v1.RespondGrokBotWidgetResponse",
        {
          agentId: dmAgent,
          entryId: "widget_dm_wizard",
          sessionId: "default", // Must normalize to canonical ""
          value: `  ${multiStepAnswer}  `,
        },
        tenantAToken,
      );
      const elapsedMs = Date.now() - t0;
      wakeDelayMs = 0;

      assert.equal(protoRespond.status, 200);
      assert.equal(protoRespond.message.accepted, true);
      assert.ok(
        elapsedMs < 250,
        `RespondGrokBotWidget must be non-blocking (<250ms despite 450ms wake), took ${elapsedMs}ms`,
      );

      const dmRows = readLedgerEntriesAsc(ledgerDb, dmAgent);
      assert.equal(
        dmRows.filter((r) => r.entryKind === "message").length,
        0,
        "1:1 RespondGrokBotWidget MUST NOT append a duplicate user chat bubble",
      );
      const resolvedWizard = dmRows.find((r) => r.entryId === "widget_dm_wizard")!;
      assert.equal(resolvedWizard.seq, wizardInitial.seq, "In-place mutation must preserve seq");
      assert.ok(resolvedWizard.updatedSeq > wizardInitial.updatedSeq, "updated_seq must strictly increase");
      assert.equal(resolvedWizard.body.respondedValue, multiStepAnswer);
      assert.equal(resolvedWizard.body.wakeOutcomeUnseen, true);
      assert.equal(resolvedWizard.body.respondedValueEchoed, undefined);
      assert.equal(resolvedWizard.body.widgetSkipped, undefined);

      assert.equal(capturedWakes.length, 1);
      assert.equal(capturedWakes[0]!.kind, "widget-answer");
      assert.equal(capturedWakes[0]!.isGroupRoom, false);
      assert.equal(capturedWakes[0]!.appendVisibleUserMessage, false);
      assert.equal(capturedWakes[0]!.offRecordMessageId, "widget:widget_dm_wizard");
      assert.match(capturedWakes[0]!.prompt, /^\[Answering your question widget_dm_wizard:/);
      assert.ok(capturedWakes[0]!.prompt.includes(multiStepAnswer));

      // Verify live `WatchGrokBotTranscripts` pushed the mutated widget row
      await waitFor(
        () =>
          watch.frames.some((f) =>
            f.entries.some(
              (e) =>
                e.entryId === "widget_dm_wizard" &&
                e.body.respondedValue === multiStepAnswer,
            ),
          ),
        5_000,
        40,
        "WatchGrokBotTranscripts live respondedValue push",
      );

      // Stale / repeat click & post-answer dismiss must return `{ accepted: false }`
      const repeatClick = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_dm_wizard", value: "50% Split" },
        tenantAToken,
      );
      assert.equal(Boolean(repeatClick.data.accepted), false);

      const dismissAfterAnswer = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DismissGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_dm_wizard" },
        tenantAToken,
      );
      assert.equal(Boolean(dismissAfterAnswer.data.accepted), false);

      // Blank value returns `{ accepted: false }`
      await cardTools.emitWidgetCard({
        agentId: dmAgent,
        entryId: "widget_dm_dismissable",
        widget: { prompt: "Enable debug trace?", options: ["Yes", "No"] },
      });
      const emptyAnswer = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_dm_dismissable", value: "   " },
        tenantAToken,
      );
      assert.equal(Boolean(emptyAnswer.data.accepted), false);

      // 2B. `DismissGrokBotWidget` sets `widgetDismissed: true` and does NOT wake LLM
      capturedWakes.length = 0;
      const dismissOk = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DismissGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_dm_dismissable" },
        tenantAToken,
      );
      assert.equal(dismissOk.data.accepted, true);
      assert.equal(capturedWakes.length, 0, "DismissGrokBotWidget must not wake an LLM turn");

      const dismissedRow = readLedgerEntriesAsc(ledgerDb, dmAgent).find(
        (r) => r.entryId === "widget_dm_dismissable",
      )!;
      assert.equal(dismissedRow.body.widgetDismissed, true);

      const answerAfterDismiss = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_dm_dismissable", value: "Yes" },
        tenantAToken,
      );
      assert.equal(Boolean(answerAfterDismiss.data.accepted), false);

      // 2C. `dismissOnMoveOn: true` auto-rejects once a newer human user message appears
      await cardTools.emitWidgetCard({
        agentId: dmAgent,
        entryId: "widget_move_on",
        widget: {
          prompt: "Quick suggestion?",
          options: ["Run lint", "Skip"],
          dismissOnMoveOn: true,
        },
      });
      ledgerDb.appendOrUpdateEntry({
        agentId: dmAgent,
        entryId: "user_msg_newer_1",
        entryKind: "message",
        body: {
          id: "user_msg_newer_1",
          kind: "message",
          role: "user",
          content: "Actually move on to building the container.",
          timestampMs: Date.now(),
        },
      });
      const movedOnRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        { agentId: dmAgent, entryId: "widget_move_on", value: "Run lint" },
        tenantAToken,
      );
      assert.equal(Boolean(movedOnRes.data.accepted), false, "dismissOnMoveOn widget must reject after newer user turn");

      // 2D. Multi-Bot Group Room (`isGroupRoom: true`): `respondedValueEchoed: true` + `replyToId: entryId` room bubble
      await cardTools.emitWidgetCard({
        agentId: roomAgent,
        entryId: "widget_room_1",
        author: { id: "bot_architect", name: "Architect Bot", avatarColor: "#8b5cf6" },
        widget: {
          prompt: "Which database engine for the shared cluster?",
          options: ["PostgreSQL 17", "SQLite WAL"],
        },
      });

      capturedWakes.length = 0;
      const roomAnswer = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        { agentId: roomAgent, entryId: "widget_room_1", value: "PostgreSQL 17" },
        tenantAToken,
      );
      assert.equal(roomAnswer.data.accepted, true);

      const roomRows = readLedgerEntriesAsc(ledgerDb, roomAgent);
      const roomWidgetRow = roomRows.find((r) => r.entryId === "widget_room_1")!;
      assert.equal(roomWidgetRow.body.respondedValue, "PostgreSQL 17");
      assert.equal(roomWidgetRow.body.respondedValueEchoed, true);
      assert.equal(roomWidgetRow.body.wakeOutcomeUnseen, undefined);

      const roomEchoBubble = roomRows.find((r) => r.entryKind === "message");
      assert.ok(roomEchoBubble, "Multi-bot room widget answer must append visible user reply bubble");
      assert.equal(roomEchoBubble.body.role, "user");
      assert.equal(roomEchoBubble.body.content, "PostgreSQL 17");
      assert.equal(roomEchoBubble.body.replyTo, "widget_room_1");
      assert.equal(roomEchoBubble.body.replyToId, "widget_room_1");

      assert.equal(capturedWakes.length, 1);
      assert.equal(capturedWakes[0]!.isGroupRoom, true);
      assert.equal(capturedWakes[0]!.appendVisibleUserMessage, true);
      assert.equal(capturedWakes[0]!.replyToId, "widget_room_1");
    } finally {
      await watch.close();
    }
  });

  it("3. enforces UserForm Mode A (structured submittedValue + wake) vs Mode B (strict Write-Only Vault & BrowserFormFiller with ZERO plaintext leakage), refusal, stale, and Dismiss (DISMISSED | ESCALATED)", async () => {
    const ownerSub = auth.getDefaultOwnerProfile().authId;
    const formAgent = "agent_t3_forms";
    agentOwners.set(formAgent, ownerSub);

    const cardTools = createFormsWidgetsCardTools({ ledgerDb });

    // ------------------------------------------------------------------------
    // 3A. Mode A (Structured Non-Secret Form): Refusal -> Valid Submit -> Vault -> Idempotency -> Stale
    // ------------------------------------------------------------------------
    const { record: modeAInitial } = await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_mode_a_release",
      formRequest: {
        title: "Release Metadata",
        instruction: "Provide release owner details and target environment.",
        reason: "profile",
        fields: [
          { id: "full_name", label: "Full Name", type: "text", required: true },
          { id: "contact_email", label: "Contact Email", type: "email", required: true },
          {
            id: "cluster",
            label: "Target Cluster",
            type: "select",
            required: true,
            options: [
              { label: "US West Prod", value: "us-west-prod" },
              { label: "EU Central Prod", value: "eu-central-prod" },
            ],
          },
          { id: "announce", label: "Announce in #releases", type: "checkbox", required: true },
        ],
      },
    });

    // Missing required field -> `{ accepted: false, refusal: { failureCode: "user-form/refused", message } }`
    const refusedMissing = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_mode_a_release",
        values: { full_name: "Ada Lovelace", contact_email: "", cluster: "us-west-prod", announce: "true" },
      },
      tenantAToken,
    );
    assert.equal(refusedMissing.status, 200);
    assert.equal(Boolean(refusedMissing.data.accepted), false);
    assert.equal(refusedMissing.data.refusal?.failureCode, USER_FORM_REFUSAL_FAILURE_CODE);
    assert.match(String(refusedMissing.data.refusal?.message ?? ""), /Contact Email/);

    // Unchecked required checkbox -> refused
    const refusedCheckbox = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_mode_a_release",
        values: {
          full_name: "Ada Lovelace",
          contact_email: "ada@acme.dev",
          cluster: "us-west-prod",
          announce: "false",
        },
      },
      tenantAToken,
    );
    assert.equal(Boolean(refusedCheckbox.data.accepted), false);
    assert.equal(refusedCheckbox.data.refusal?.failureCode, USER_FORM_REFUSAL_FAILURE_CODE);

    // Valid Mode A submit with `saveToVault: true` (`PERSONAL`)
    capturedWakes.length = 0;
    savedVaultFields.length = 0;
    const modeASubmit = await callConnectProto(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      "aiserver.v1.SubmitGrokBotUserFormRequest",
      "aiserver.v1.SubmitGrokBotUserFormResponse",
      {
        agentId: formAgent,
        entryId: "form_mode_a_release",
        values: {
          full_name: "Ada Lovelace",
          contact_email: "ada@acme.dev",
          cluster: "us-west-prod",
          announce: "true",
        },
        platform: GROK_BOT_USER_FORM_CLIENT_PLATFORM_DESKTOP,
        saveToVault: true,
        vaultTarget: GROK_BOT_USER_FORM_VAULT_TARGET_PERSONAL,
      },
      tenantAToken,
    );
    assert.equal(modeASubmit.status, 200);
    assert.equal(modeASubmit.message.accepted, true);

    const modeARow = readLedgerEntriesAsc(ledgerDb, formAgent).find(
      (r) => r.entryId === "form_mode_a_release",
    )!;
    assert.equal(modeARow.seq, modeAInitial.seq);
    assert.ok(modeARow.updatedSeq > modeAInitial.updatedSeq);
    assert.equal(modeARow.body.formResolution, "submitted");
    assert.equal(modeARow.body.formSubmissionEffect, undefined);
    assert.deepEqual(modeARow.body.formFieldOutcomes, [
      { id: "full_name", filled: true, submittedValue: "Ada Lovelace" },
      { id: "contact_email", filled: true, submittedValue: "ada@acme.dev" },
      { id: "cluster", filled: true, submittedValue: "us-west-prod" },
      { id: "announce", filled: true, submittedValue: "true" },
    ]);

    assert.equal(capturedWakes.length, 1);
    assert.equal(capturedWakes[0]!.kind, "user-form-submit");
    assert.ok(capturedWakes[0]!.prompt.includes("Ada Lovelace"));
    assert.ok(capturedWakes[0]!.prompt.includes("US West Prod (us-west-prod)"));

    // Personal vault received `name` & `email` (excluding `select` and `checkbox`)
    assert.equal(savedVaultFields.length, 2);
    assert.deepEqual(
      savedVaultFields.map((v) => ({ scope: v.scope, kind: v.kind, value: v.value })),
      [
        { scope: "personal", kind: "name", value: "Ada Lovelace" },
        { scope: "personal", kind: "email", value: "ada@acme.dev" },
      ],
    );

    // Empty-values client wake-reconciliation call returns `{ accepted: true }`; non-empty returns `{ accepted: false }` (`stale`)
    const reconcileSubmit = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      { agentId: formAgent, entryId: "form_mode_a_release", values: {} },
      tenantAToken,
    );
    assert.equal(reconcileSubmit.data.accepted, true);

    const staleSubmit = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      { agentId: formAgent, entryId: "form_mode_a_release", values: { full_name: "Grace Hopper" } },
      tenantAToken,
    );
    assert.equal(Boolean(staleSubmit.data.accepted), false);
    assert.equal(staleSubmit.data.refusal, undefined);

    // ------------------------------------------------------------------------
    // 3B. Mode B Write-Only Invariant (Password + OTP + `secureValues` + DOM `target`)
    // ------------------------------------------------------------------------
    const CANARY_PASSWORD = "CANARY_SECRET_PW_994812_DO_NOT_LEAK";
    const CANARY_OTP = "884920_OTP_CANARY_NEVER_LOG";
    const CANARY_API_TOKEN = "xai-canary-write-only-token-773190";

    // B1: Secret Credential Form (email + password + otp, saveToVault: AGENT)
    await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_mode_b_secrets",
      formRequest: {
        title: "Staging Registry Sign-In",
        instruction: "Authenticate against registry.acme.internal.",
        reason: "auth",
        domain: "registry.acme.internal",
        saveAvailable: true,
        fields: [
          { id: "login_email", label: "Work Email", type: "email", required: true },
          { id: "login_pw", label: "Registry Password", type: "password", required: true },
          { id: "totp_code", label: "Authenticator OTP", type: "otp", required: true },
        ],
      },
    });

    capturedWakes.length = 0;
    savedVaultFields.length = 0;
    savedVaultSecrets.length = 0;

    const modeBSecretRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_mode_b_secrets",
        values: {
          login_email: "ops-admin@acme.internal",
          login_pw: CANARY_PASSWORD,
          totp_code: CANARY_OTP,
        },
        saveToVault: true,
        vaultTarget: GROK_BOT_USER_FORM_VAULT_TARGET_AGENT,
      },
      tenantAToken,
    );
    assert.equal(modeBSecretRes.data.accepted, true);

    // Verify Vault received write-only secrets + agent-scoped non-secret email
    assert.equal(savedVaultSecrets.length, 2);
    assert.equal(savedVaultSecrets[0]!.scope, "agent");
    assert.equal(savedVaultSecrets[0]!.agentId, formAgent);
    assert.equal(savedVaultSecrets[0]!.value, CANARY_PASSWORD);
    assert.equal(savedVaultSecrets[1]!.value, CANARY_OTP);
    assert.equal(savedVaultFields.length, 1);
    assert.equal(savedVaultFields[0]!.kind, "email");
    assert.equal(savedVaultFields[0]!.scope, "agent");

    // STRICT WRITE-ONLY ZERO-LEAK AUDIT on Mode B:
    const modeBRow = readLedgerEntriesAsc(ledgerDb, formAgent).find(
      (r) => r.entryId === "form_mode_b_secrets",
    )!;
    assert.equal(modeBRow.body.formResolution, "submitted");
    assert.equal(modeBRow.body.formSubmissionEffect, undefined);
    for (const outcome of modeBRow.body.formFieldOutcomes as Array<Record<string, unknown>>) {
      assert.equal(outcome.filled, true);
      assert.equal("submittedValue" in outcome, false, "Mode B outcomes MUST NOT contain submittedValue");
      assert.equal(outcome.submittedValue, undefined);
    }

    // Raw SQLite serialized bytes must contain ZERO occurrences of secrets
    const rawStreamDump = ledgerDb
      .listTranscriptEntries({ agentId: formAgent, limit: 200 })
      .entries.map((e) => utf8Decoder.decode(e.body))
      .join("\n");
    assert.equal(rawStreamDump.includes(CANARY_PASSWORD), false, "Canary password leaked to ledger DB!");
    assert.equal(rawStreamDump.includes(CANARY_OTP), false, "Canary OTP leaked to ledger DB!");
    assert.equal(rawStreamDump.includes("ops-admin@acme.internal"), false, "Mode B email leaked to ledger DB!");

    // Continuation wake prompt must contain ZERO occurrences of secrets
    assert.equal(capturedWakes.length, 1);
    const modeBWakePrompt = capturedWakes[0]!.prompt;
    assert.equal(modeBWakePrompt.includes(CANARY_PASSWORD), false, "Canary password leaked to wake prompt!");
    assert.equal(modeBWakePrompt.includes(CANARY_OTP), false, "Canary OTP leaked to wake prompt!");
    assert.equal(modeBWakePrompt.includes("ops-admin@acme.internal"), false);
    assert.ok(modeBWakePrompt.includes("Submitted values are write-only for EVERY field"));

    // B2: `secureValues: true` form + Browser DOM `target` autofill (success & driver_unavailable `fill_failed`)
    await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_mode_b_dom_ok",
      formRequest: {
        title: "SSO Browser Autofill",
        instruction: "Fill token directly into live sandbox tab.",
        reason: "auth",
        domain: "sso.acme.internal",
        secureValues: true,
        submitAfterFill: true,
        fields: [
          {
            id: "sso_token",
            label: "SSO Token",
            type: "text",
            required: true,
            target: { kind: "ref", value: "e17" },
          },
        ],
      },
    });

    capturedWakes.length = 0;
    let capturedBrowserFillHost: string | undefined;
    customBrowserFillImpl = async (params) => {
      capturedBrowserFillHost = params.consentedHost;
      assert.equal(params.values[0]?.value, CANARY_API_TOKEN);
      return {
        outcomes: [{ id: "sso_token", filled: true }],
        submit: { attempted: true, succeeded: true },
      };
    };

    const domOkRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_mode_b_dom_ok",
        values: { sso_token: CANARY_API_TOKEN },
      },
      tenantAToken,
    );
    customBrowserFillImpl = undefined;

    assert.equal(domOkRes.data.accepted, true);
    assert.equal(capturedBrowserFillHost, "sso.acme.internal");
    const domOkRow = readLedgerEntriesAsc(ledgerDb, formAgent).find(
      (r) => r.entryId === "form_mode_b_dom_ok",
    )!;
    assert.equal(domOkRow.body.formResolution, "submitted");
    assert.deepEqual(domOkRow.body.formFieldOutcomes, [{ id: "sso_token", filled: true }]);
    assert.equal(JSON.stringify(domOkRow.body).includes(CANARY_API_TOKEN), false);
    assert.equal(capturedWakes[0]!.prompt.includes(CANARY_API_TOKEN), false);
    assert.ok(capturedWakes[0]!.prompt.includes("filled into the page"));

    // Targeted form when browser driver is unavailable -> `formResolution: "fill_failed"`
    await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_mode_b_dom_fail",
      formRequest: {
        title: "Unreachable Browser Target",
        instruction: "Fill code into offline sandbox.",
        reason: "auth",
        fields: [
          {
            id: "code",
            label: "Code",
            type: "otp",
            required: true,
            target: { kind: "selector", value: "#otp-input" },
          },
        ],
      },
    });
    browserFillerEnabled = false;
    capturedWakes.length = 0;
    try {
      const domFailRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
        { agentId: formAgent, entryId: "form_mode_b_dom_fail", values: { code: CANARY_OTP } },
        tenantAToken,
      );
      assert.equal(domFailRes.data.accepted, true);
      const domFailRow = readLedgerEntriesAsc(ledgerDb, formAgent).find(
        (r) => r.entryId === "form_mode_b_dom_fail",
      )!;
      assert.equal(domFailRow.body.formResolution, "fill_failed");
      assert.deepEqual(domFailRow.body.formFieldOutcomes, [
        { id: "code", filled: false, fillFailed: true },
      ]);
      assert.equal(capturedWakes[0]!.prompt.includes(CANARY_OTP), false);
      assert.ok(capturedWakes[0]!.prompt.includes("FILL FAILED"));
    } finally {
      browserFillerEnabled = true;
    }

    // ------------------------------------------------------------------------
    // 3C. `DismissGrokBotUserForm` (`DISMISSED` wakes vs `ESCALATED` appends box handoff & parks)
    // ------------------------------------------------------------------------
    await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_dismiss_declined",
      formRequest: {
        title: "Optional Billing Address",
        instruction: "Enter billing street if invoice needed.",
        fields: [{ id: "street", label: "Street", type: "text" }],
      },
    });
    capturedWakes.length = 0;
    const dismissRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_dismiss_declined",
        mode: GROK_BOT_USER_FORM_DISMISS_MODE_DISMISSED,
      },
      tenantAToken,
    );
    assert.equal(dismissRes.data.accepted, true);
    const dismissedFormRow = readLedgerEntriesAsc(ledgerDb, formAgent).find(
      (r) => r.entryId === "form_dismiss_declined",
    )!;
    assert.equal(dismissedFormRow.body.formResolution, "dismissed");
    assert.equal(capturedWakes.length, 1);
    assert.equal(capturedWakes[0]!.kind, "user-form-dismiss");
    assert.match(capturedWakes[0]!.prompt, /dismissed your form "Optional Billing Address"/);

    // `ESCALATED` (`mode = 2`): stamps `"escalated"`, appends box handoff entry, and fires 0 LLM wakes
    await cardTools.emitUserFormCard({
      agentId: formAgent,
      entryId: "form_dismiss_escalated",
      formRequest: {
        title: "Hardware Security Key Touch",
        instruction: "Complete WebAuthn challenge inside the remote browser window.",
        reason: "auth",
        fields: [{ id: "pin", label: "Backup PIN", type: "password" }],
      },
    });
    capturedWakes.length = 0;
    const escalateRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/DismissGrokBotUserForm",
      {
        agentId: formAgent,
        entryId: "form_dismiss_escalated",
        mode: GROK_BOT_USER_FORM_DISMISS_MODE_ESCALATED,
      },
      tenantAToken,
    );
    assert.equal(escalateRes.data.accepted, true);
    assert.equal(capturedWakes.length, 0, "ESCALATED dismiss must park agent without waking an LLM turn");

    const postEscalateRows = readLedgerEntriesAsc(ledgerDb, formAgent);
    const escalatedRow = postEscalateRows.find((r) => r.entryId === "form_dismiss_escalated")!;
    assert.equal(escalatedRow.body.formResolution, "escalated");

    const handoffRow = postEscalateRows.find(
      (r) => typeof r.body.boxRequestId === "string" && r.body.boxRequestId.startsWith("box_req_"),
    );
    assert.ok(handoffRow, "ESCALATED dismiss must append a box handoff send-message entry");
    assert.equal(
      handoffRow.body.boxInstruction,
      "Complete WebAuthn challenge inside the remote browser window.",
    );
  });

  it("4. integrates seamlessly with booted SandHost (leaseBackgroundSession dual-write + default wake) and renders native UserForm + Widget cards in unmodified real Grok Bot 1.17.0 on isolated Xvfb (123..132)", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected real Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`);

    // Minimal loopback OpenAI Chat Completions mock so SandHost's real OpenAI turn executor
    // receives the continuation wake prompt and completes a real turn without external network!
    const receivedOpenAIMessages: string[] = [];
    const mockOpenAIServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      receivedOpenAIMessages.push(rawBody);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-m5-i1-wake",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-4.1-mini",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "Automated preflight executed after widget confirmation.",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      );
    });
    const mockOpenAIPort = await allocateHighLoopbackPort();
    await new Promise<void>((resolve) =>
      mockOpenAIServer.listen(mockOpenAIPort, "127.0.0.1", () => resolve()),
    );

    const e2eTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i1-real-117-"));
    const e2ePort = await allocateHighLoopbackPort();
    const e2eConfig = loadOpenGrokBotConfig({
      DATA_DIR: e2eTmpDir,
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: String(e2ePort),
      PUBLIC_BASE_URL: `http://127.0.0.1:${e2ePort}`,
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      SANDBOX_ENABLED: "false",
      OPENAI_BASE_URL: `http://127.0.0.1:${mockOpenAIPort}/v1`,
      OPENAI_API_KEY: "sk-m5-i1-local-mock",
      OPENAI_MODEL: "gpt-4.1-mini",
    });

    let service: RunningOpenGrokBotService | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;
    const clientTmp = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i1-client-"));

    try {
      service = await bootOpenGrokBotService(e2eConfig);
      const liveBaseUrl = service.listenUrl;

      // Mount `registerFormsWidgetsController` onto the live `HttpEdgeServer` dispatcher with ZERO edits to `grokbot-service-adapter.ts`
      const liveDispatcher = (
        service.httpServer as unknown as { dispatcher: MutableConnectRpcDispatcher }
      ).dispatcher;

      // Suppress mock LLM turn bubble ONLY on the UI showcase Main Bot so its cards stay un-scrolled,
      // while exercising the real default `SandHost` `tm.sendPrompt` wake on a dedicated verification agent!
      let showcaseMainAgentId = "";
      registerFormsWidgetsController(liveDispatcher, {
        ledgerDb: service.ledgerDb,
        host: service.host,
        authenticateRequest: (req) => service!.auth.authenticateRequest(req),
        authorizeAgentAccess: async (agentId, principal) => {
          const ownerProfile = service!.auth.getDefaultOwnerProfile();
          if (principal.authId !== ownerProfile.authId) {
            throw ConnectRpcError.permissionDenied("cross-tenant access denied");
          }
          const tm = service!.host.sandHost.transcript as any;
          if (!tm?.sessionStore?.agentExists?.(agentId)) {
            throw ConnectRpcError.notFound(`agent not found: ${agentId}`);
          }
          return { isGroupRoom: false };
        },
        wakePort: {
          async dispatchWake(req) {
            if (req.agentId === showcaseMainAgentId) {
              return;
            }
            const tm = service!.host.sandHost.transcript as any;
            await tm.sendPrompt(req.prompt, {
              agentId: req.agentId,
              appendUserMessage: req.appendVisibleUserMessage,
              ...(req.offRecordMessageId ? { offRecordMessageId: req.offRecordMessageId } : {}),
              awaitTurn: false,
            });
          },
        },
      });

      const ownerToken = await mintAccessTokenViaPkce(liveBaseUrl, ADMIN_PASSWORD);

      // 4A. Verify real `SandHost` (`leaseBackgroundSession` + `tm.sendPrompt` non-blocking continuation turn)
      const createWakeAgent = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Temp Wake Verify Bot", avatarColor: "#10b981" },
        ownerToken,
      );
      assert.equal(createWakeAgent.status, 200);
      const wakeAgentId = String(
        createWakeAgent.data.agent.agentId || createWakeAgent.data.agent.id,
      );

      const liveCardTools = createFormsWidgetsCardTools({
        ledgerDb: service.ledgerDb,
        host: service.host,
      });
      await liveCardTools.emitWidgetCard({
        agentId: wakeAgentId,
        entryId: "entry_host_wake_widget",
        widget: {
          prompt: "Run automated preflight?",
          options: ["Run Preflight", "Skip"],
        },
      });

      const hostWakeRes = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        {
          agentId: wakeAgentId,
          entryId: "entry_host_wake_widget",
          value: "Run Preflight",
        },
        ownerToken,
      );
      assert.equal(hostWakeRes.status, 200);
      assert.equal(hostWakeRes.data.accepted, true);

      // Wait for real `SandHost` OpenAI executor continuation turn to receive the widget answer prompt
      await waitFor(
        async () => {
          const tm = service!.host.sandHost.transcript as any;
          const running = Boolean(tm?.runLifecycle?.runningAgentIds?.()?.has?.(wakeAgentId));
          return (
            !running &&
            receivedOpenAIMessages.some(
              (m) =>
                m.includes("Answering your question entry_host_wake_widget") &&
                m.includes("Run Preflight"),
            )
          );
        },
        10_000,
        60,
        "SandHost default sendPrompt continuation turn receiving widget answer prompt",
      );

      // Verify `SandAgentDb` via `leaseBackgroundSession` also persisted `respondedValue` without duplicate user bubbles
      const tm = service.host.sandHost.transcript as any;
      const lease = await tm.sessions.leaseBackgroundSession(wakeAgentId);
      try {
        const persistedInSandDb = lease.session.db.getEntryById("entry_host_wake_widget");
        assert.equal(persistedInSandDb?.respondedValue, "Run Preflight");
      } finally {
        lease?.[Symbol.dispose]?.();
      }
      assert.equal(
        readLedgerEntriesAsc(service.ledgerDb, wakeAgentId).filter(
          (r) => r.entryKind === "message" && r.body.role === "user",
        ).length,
        0,
        "1:1 SandHost continuation turn must not append duplicate user message bubbles",
      );

      // Create 5 realistic 1:1 bots first (keeping wakeAgentId + 4 companion bots) so `Grok Bot 1.17.0`
      // renders the full vertical sidebar (>= 6 conversations) with 1:1 single avatars!
      for (const [botName, botColor] of [
        ["UserForm Mode-A Verifier", "#8b5cf6"],
        ["Vault Write-Only Guard", "#f59e0b"],
        ["Staging Canary Monitor", "#06b6d4"],
        ["Cluster Health Auditor", "#ec4899"],
      ] as const) {
        await sleep(8);
        const cr = await callConnectJson(
          liveBaseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { name: botName, avatarColor: botColor },
          ownerToken,
        );
        assert.equal(cr.status, 200);
      }

      await sleep(15);

      // 4B. Create 1:1 Main Bot (`Release Ops Copilot` + orange Main Bot star badge!) LAST so it sits at Row 0
      const createMain = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          name: "Release Ops Copilot",
          avatarColor: "#3b82f6",
        },
        ownerToken,
      );
      assert.equal(createMain.status, 200);
      showcaseMainAgentId = String(
        createMain.data.agent.agentId || createMain.data.agent.id,
      );

      const setMainRes = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: showcaseMainAgentId },
        ownerToken,
      );
      assert.equal(setMainRes.status, 200);

      const baseTs = Date.now();

      // 1) Concise initial user prompt
      const userPromptEntry = {
        id: "entry_m5_user_prompt_1",
        kind: "message",
        role: "user",
        content: "Prepare v0.5.0 production rollout gates and interactive release sign-off.",
        isStreaming: false,
        timestampMs: baseTs,
      };
      const mainLease = await tm.sessions.leaseBackgroundSession(showcaseMainAgentId);
      try {
        mainLease.session.db.appendTranscriptEntry(userPromptEntry);
      } finally {
        mainLease?.[Symbol.dispose]?.();
      }
      service.ledgerDb.appendOrUpdateEntry({
        agentId: showcaseMainAgentId,
        entryId: userPromptEntry.id,
        entryKind: "message",
        body: userPromptEntry,
      });

      // 2) Resolved Widget card (answered via live ConnectRPC `RespondGrokBotWidget`!)
      await liveCardTools.emitWidgetCard({
        agentId: showcaseMainAgentId,
        entryId: "entry_m5_widget_resolved",
        timestampMs: baseTs + 2_000,
        widget: {
          prompt: "Traffic rollout strategy",
          options: [
            { label: "Canary 10% -> 100%", value: "Canary 10% -> 100%", style: "primary" },
            { label: "Blue-Green Instant", value: "Blue-Green Instant" },
          ],
        },
      });
      const resolveShowcaseWidget = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/RespondGrokBotWidget",
        {
          agentId: showcaseMainAgentId,
          entryId: "entry_m5_widget_resolved",
          value: "Canary 10% -> 100%",
        },
        ownerToken,
      );
      assert.equal(resolveShowcaseWidget.data.accepted, true);

      // 3) Active interactive `Widget` choice card (live selectable buttons in 1.17.0 UI)
      await liveCardTools.emitWidgetCard({
        agentId: showcaseMainAgentId,
        entryId: "entry_m5_widget_active",
        timestampMs: baseTs + 4_000,
        widget: {
          prompt: "Select post-deploy verification gate",
          helpText: "Choose the automated health check required before promoting canary traffic.",
          options: [
            {
              label: "Full E2E Smoke Suite",
              value: "e2e_smoke",
              description: "Runs ConnectRPC + sandbox health probes (3m)",
              style: "primary",
            },
            {
              label: "p99 Latency Watch (15m)",
              value: "p99_watch",
              description: "Auto-rollback if error rate exceeds 0.5%",
            },
            {
              label: "Manual On-Call Gate",
              value: "manual_gate",
            },
          ],
        },
      });

      // 4) Active fillable `RequestUserForm` card (live interactive form inputs + Submit/Dismiss in 1.17.0 UI)
      await liveCardTools.emitUserFormCard({
        agentId: showcaseMainAgentId,
        entryId: "entry_m5_form_active",
        timestampMs: baseTs + 6_000,
        formRequest: {
          title: "Production Release Sign-Off (v0.5.0)",
          instruction:
            "Confirm release tag, target production cluster, and release-channel notification before cutover.",
          reason: "other",
          fields: [
            {
              id: "release_tag",
              label: "Release Tag",
              type: "text",
              required: true,
              defaultValue: "v0.5.0-rc1",
              placeholder: "e.g. v0.5.0",
            },
            {
              id: "target_cluster",
              label: "Target Production Cluster",
              type: "select",
              required: true,
              defaultValue: "us-west-2-prod",
              options: [
                { label: "us-west-2 (Primary Prod)", value: "us-west-2-prod" },
                { label: "eu-central-1 (EU Sovereign)", value: "eu-central-1-prod" },
              ],
            },
            {
              id: "notify_oncall",
              label: "Announce release in #release-ops",
              type: "checkbox",
              defaultValue: "true",
            },
          ],
        },
      });

      await (service.host.extensions as any)?.api?.("transcript-publish")?.sweepAndFlushAll?.();

      const rosterCheck = await callConnectJson(
        liveBaseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        ownerToken,
      );
      assert.equal(rosterCheck.status, 200);
      const sortedSidebarIds = [...(rosterCheck.data.agents ?? [])]
        .sort((a: any, b: any) => Number(b.updatedAtMs ?? 0) - Number(a.updatedAtMs ?? 0))
        .map((a: any) => String(a.agentId || a.id));
      assert.ok(
        sortedSidebarIds.length >= 6,
        `Expected >= 6 conversations for full Grok Bot 1.17.0 vertical sidebar, got ${sortedSidebarIds.length}`,
      );
      const mainSidebarRowIdx = Math.max(0, sortedSidebarIds.indexOf(showcaseMainAgentId));

      // 4C. Launch unmodified real `Grok Bot 1.17.0` on isolated Xvfb STRICTLY in `findFreeDisplay(123, 132)`
      fs.mkdirSync(path.dirname(WORKTREE_SCREENSHOT_PATH), { recursive: true });
      fs.mkdirSync(path.dirname(MAIN_REPO_SCREENSHOT_PATH), { recursive: true });

      const displayNum = findFreeDisplay(123, 132);
      assert.ok(
        displayNum >= 123 && displayNum <= 132,
        `M5-I1 Xvfb display must be within :123..:132, got :${displayNum}`,
      );
      const display = `:${displayNum}`;

      const fakeBinDir = path.join(clientTmp, "bin");
      const browserUrlsLog = path.join(clientTmp, "opened-urls.log");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const xdgOpenStub = path.join(fakeBinDir, "xdg-open");
      fs.writeFileSync(
        xdgOpenStub,
        `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${browserUrlsLog}"\nexit 0\n`,
        { mode: 0o755 },
      );

      xvfb = spawn(
        "/usr/bin/Xvfb",
        [display, "-screen", "0", "1440x900x24", "-ac", "-nolisten", "tcp"],
        { stdio: "ignore", detached: true },
      );
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        8_000,
        80,
        `Xvfb ${display} socket`,
      );

      const recordedOffset = service.httpServer.getRecordedRequests().length;

      grokProc = spawn(
        GROK_BOT_BIN,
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
            SAND_BACKEND_URL: liveBaseUrl,
            SAND_CURSOR_WEBSITE_URL: liveBaseUrl,
            SAND_DISABLE_TELEMETRY: "1",
            SAND_DISABLE_ANALYTICS: "1",
          },
        },
      );

      let grokStderr = "";
      grokProc.stderr?.on("data", (chunk: Buffer) => {
        if (grokStderr.length < 16_000) {
          grokStderr += chunk.toString("utf8");
        }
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

      await sleep(1400);

      const findOpenedLoginUrl = (): string | undefined => {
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
        ] as const) {
          if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
          try {
            execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
          } catch {}
          await sleep(240);
        }
        if (!findOpenedLoginUrl() && service.auth.listPendingChallenges().length === 0) {
          for (const keySeq of [["Return"], ["Tab", "Return"], ["Tab", "Tab", "Return"]]) {
            if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
            try {
              execFileSync("/usr/bin/xdotool", ["key", ...keySeq], {
                env: { ...process.env, DISPLAY: display },
                stdio: "ignore",
              });
            } catch {}
            await sleep(260);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 240)})`,
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const approve = await fetch(`${liveBaseUrl}/loginDeepControl`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            uuid: u.searchParams.get("uuid"),
            challenge: u.searchParams.get("challenge"),
            password: ADMIN_PASSWORD,
            action: "approve",
          }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, ADMIN_PASSWORD);
      }

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          return (
            reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200) &&
            reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200)
          );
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
      await sleep(400);

      // Select Main Bot (`Release Ops Copilot`) row in vertical sidebar
      const rowCenterY = 90 + mainSidebarRowIdx * 58;
      const beforeRowClickOffset = service.httpServer.getRecordedRequests().length;
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", String(rowCenterY), "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      await waitFor(
        () => {
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          return (
            reqs.slice(beforeRowClickOffset - recordedOffset).length > 0 ||
            reqs.some((r) => r.url.includes("ListGrokBotTranscriptEntries") && r.statusCode === 200)
          );
        },
        10_000,
        120,
        "Grok Bot 1.17.0 transcript hydration for Main Bot cards",
      );

      // Park cursor in neutral bottom-left sidebar area so no hover tooltip obscures cards
      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(2400);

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
          WORKTREE_SCREENSHOT_PATH,
        ],
        { stdio: "inherit" },
      );

      const shotStat = fs.statSync(WORKTREE_SCREENSHOT_PATH);
      assert.ok(
        shotStat.size > 35 * 1024,
        `Expected real Grok Bot 1.17.0 screenshot > 35KB, got ${shotStat.size}`,
      );

      if (path.resolve(WORKTREE_SCREENSHOT_PATH) !== path.resolve(MAIN_REPO_SCREENSHOT_PATH)) {
        fs.copyFileSync(WORKTREE_SCREENSHOT_PATH, MAIN_REPO_SCREENSHOT_PATH);
      }

      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        unexpected5xx,
        [],
        `Real Grok Bot 1.17.0 encountered unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      killProcessGroupSafe(xvfb?.pid, "SIGTERM");
      await sleep(150);
      await service?.shutdown();
      await new Promise<void>((resolve) => mockOpenAIServer.close(() => resolve()));
      fs.rmSync(clientTmp, { recursive: true, force: true });
      fs.rmSync(e2eTmpDir, { recursive: true, force: true });
    }
  });
});
