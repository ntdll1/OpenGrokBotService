import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AnyMessage, MessageType } from "@bufbuild/protobuf";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  ApprovalCardExpiredError,
  IsolatedWriteOnlySecretVault,
  boxEnvSecretTarget,
  registerApprovalsDraftsController,
  validateGrokBotSecretName,
  validateGrokBotSecretValue,
  type ApprovalsDraftsControllerHandle,
  type AutoReviewApprovalCardEntry,
  type ConnectorGrantCardEntry,
  type DraftCardTranscriptEntry,
  type DraftExecutionOutcome,
  type LocalToolPermissionCardEntry,
  type SecretRequestCardEntry,
} from "../src/ogbs/edge/approvals-drafts-controller.ts";
import { HttpEdgeServer } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import type { AuthenticatedPrincipal } from "../src/ogbs/edge/pkce-auth-controller.ts";
import { PkceAuthController } from "../src/ogbs/edge/pkce-auth-controller.ts";
import { bootOpenGrokBotService, type RunningOpenGrokBotService } from "../src/ogbs/index.ts";
import {
  DiscardGrokBotDraftRequest,
  DiscardGrokBotDraftResponse,
  GrokBotAutoReviewApprovalResolution,
  GrokBotConnectorGrantResolution,
  GrokBotLocalToolPermissionCardResolution,
  ResolveGrokBotAutoReviewApprovalRequest,
  ResolveGrokBotAutoReviewApprovalResponse,
  ResolveGrokBotConnectorGrantRequest,
  ResolveGrokBotConnectorGrantResponse,
  ResolveGrokBotLocalToolPermissionRequest,
  ResolveGrokBotLocalToolPermissionResponse,
  SendGrokBotDraftRequest,
  SendGrokBotDraftResponse,
  SubmitGrokBotSecretRequest,
  SubmitGrokBotSecretResponse,
  WatchGrokBotTranscriptsRequest,
  lookupRpcMethod,
} from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_END_STREAM,
  ConnectCodec,
  ConnectCode,
  ConnectEnvelopeDecoder,
  ConnectRpcError,
  encodeConnectEnvelopeFrame,
  type ConnectRpcDispatcher,
} from "../src/ogbs/proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import { WatchGrokBotTranscriptsHub } from "../src/ogbs/transcript-watch/watch-transcripts-hub.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_REL = "artifacts/screenshots/v0.5.0/m5-i5-grokbot-117-approvals-drafts.png";
const WORKTREE_SCREENSHOT_PATH = path.join(REPO_ROOT, SCREENSHOT_REL);
const MAIN_REPO_SCREENSHOT_PATH = path.join(MAIN_REPO_ROOT, SCREENSHOT_REL);

const FORBIDDEN_PORTS = new Set([1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789]);
const ADMIN_PASSWORD = "m5-i5-test-owner-password";

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

const textDecoder = new TextDecoder("utf-8", { fatal: false });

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
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function killOwnedProcess(proc: ChildProcess | undefined, detached = false): void {
  if (!proc || proc.pid === undefined) return;
  if (detached) {
    try {
      process.kill(-proc.pid, "SIGKILL");
      return;
    } catch {
      // Fallback to direct PID kill
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Already exited
  }
}

const WatchStreamEventType = lookupRpcMethod(
  "aiserver.v1.GrokBotService",
  "WatchGrokBotTranscripts",
)!.O;

function extractEntriesFromWatchFrame(
  node: unknown,
  out: Array<{ entryId: string; bodyText: string }> = [],
): Array<{ entryId: string; bodyText: string }> {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) extractEntriesFromWatchFrame(item, out);
    return out;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.entryId === "string" && rec.body instanceof Uint8Array) {
    out.push({ entryId: rec.entryId, bodyText: textDecoder.decode(rec.body) });
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === "object" && !(val instanceof Uint8Array)) {
      extractEntriesFromWatchFrame(val, out);
    }
  }
  return out;
}

async function issueTokenOverHttp(baseUrl: string, password = ADMIN_PASSWORD): Promise<string> {
  const verifier = "m5i5_pkce_verifier_0123456789abcdef0123456789abcdef";
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const uuid = crypto.randomUUID();
  const getPage = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(getPage.status, 200, `GET /loginDeepControl status=${getPage.status}`);
  const approve = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ uuid, challenge, password, action: "approve" }),
  });
  assert.equal(approve.status, 200, `POST /loginDeepControl status=${approve.status}`);
  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200, `GET /auth/poll status=${pollRes.status}`);
  const pollJson = (await pollRes.json()) as Record<string, unknown>;
  const token = String(pollJson.accessToken ?? pollJson.access_token ?? "");
  assert.ok(token.length > 10, `Expected accessToken from /auth/poll, got ${JSON.stringify(pollJson)}`);
  return token;
}

async function callUnaryProto(params: {
  readonly baseUrl: string;
  readonly methodName: string;
  readonly reqType: MessageType<AnyMessage>;
  readonly resType: MessageType<AnyMessage>;
  readonly payload: Record<string, unknown>;
  readonly token?: string;
  readonly wireMode: "proto" | "connect+proto";
}): Promise<{
  readonly status: number;
  readonly headers: Headers;
  readonly message?: AnyMessage;
  readonly errorBody?: { readonly code?: string; readonly message?: string };
}> {
  const msg = new params.reqType(params.payload as any);
  const protoBytes = msg.toBinary();
  const bodyBytes =
    params.wireMode === "connect+proto"
      ? encodeConnectEnvelopeFrame(0, protoBytes)
      : protoBytes;
  const contentType =
    params.wireMode === "connect+proto" ? "application/connect+proto" : "application/proto";

  const res = await fetch(
    `${params.baseUrl}/aiserver.v1.GrokBotService/${params.methodName}`,
    {
      method: "POST",
      headers: {
        "Content-Type": contentType,
        "Connect-Protocol-Version": "1",
        ...(params.token ? { Authorization: `Bearer ${params.token}` } : {}),
      },
      body: Buffer.from(bodyBytes),
    },
  );

  const rawBuf = new Uint8Array(await res.arrayBuffer());
  if (params.wireMode === "proto") {
    if (res.status !== 200) {
      let errorBody: { code?: string; message?: string } | undefined;
      try {
        errorBody = JSON.parse(textDecoder.decode(rawBuf));
      } catch {
        errorBody = { message: textDecoder.decode(rawBuf) };
      }
      return { status: res.status, headers: res.headers, errorBody };
    }
    return {
      status: res.status,
      headers: res.headers,
      message: params.resType.fromBinary(rawBuf),
    };
  }

  // `application/connect+proto` framing
  if (res.status !== 200 && (res.headers.get("content-type") ?? "").includes("json")) {
    const errorBody = JSON.parse(textDecoder.decode(rawBuf));
    return { status: res.status, headers: res.headers, errorBody };
  }

  const decoder = new ConnectEnvelopeDecoder();
  const frames = decoder.push(rawBuf);
  decoder.assertComplete();

  let decodedMsg: AnyMessage | undefined;
  let endError: { code?: string; message?: string } | undefined;
  for (const frame of frames) {
    if ((frame.flags & CONNECT_FLAG_END_STREAM) !== 0) {
      const endJson = JSON.parse(textDecoder.decode(frame.data));
      if (endJson?.error) {
        endError = endJson.error;
      }
    } else {
      decodedMsg = params.resType.fromBinary(frame.data);
    }
  }
  return {
    status: res.status,
    headers: res.headers,
    ...(decodedMsg ? { message: decodedMsg } : {}),
    ...(endError ? { errorBody: endError } : {}),
  };
}

async function callConnectJson(
  baseUrl: string,
  rpcPath: string,
  payload: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; data: any }> {
  const res = await fetch(`${baseUrl}/${rpcPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    data: text ? JSON.parse(text) : {},
  };
}

interface StandaloneHarness {
  readonly tmpDir: string;
  readonly baseUrl: string;
  readonly port: number;
  readonly auth: PkceAuthController;
  readonly ownerToken: string;
  readonly ownerPrincipal: AuthenticatedPrincipal;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly watchHub: WatchGrokBotTranscriptsHub;
  readonly vault: IsolatedWriteOnlySecretVault;
  readonly controller: ApprovalsDraftsControllerHandle;
  readonly wakeCalls: Array<{
    readonly agentId: string;
    readonly sessionId: string;
    readonly hiddenPrompt: string;
    readonly reason: string;
    readonly wakeOutcomeEntryIds?: readonly string[];
  }>;
  readonly persistedAlwaysRules: Array<{
    readonly agentId: string;
    readonly proposedRule: string;
    readonly surface?: string;
  }>;
  readonly persistedStandingGrants: Array<{
    readonly agentId: string;
    readonly serverId?: string;
    readonly serverName: string;
    readonly scope: string;
  }>;
  readonly isolatedWorkerEnv: Map<string, string>;
  setNextDraftOutcome(outcome: DraftExecutionOutcome | ((args: any) => Promise<DraftExecutionOutcome>)): void;
  registerXPressToken(token: string): void;
  authorizeAgentForOwner(agentId: string): void;
  openWatchCollector(agentId: string, sessionId?: string): Promise<{
    readonly frames: any[];
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
}

async function createStandaloneHarness(): Promise<StandaloneHarness> {
  const tmpDir = fs.mkdtempSync("/tmp/ogbs-m5-i5-unit-");
  const config = loadOpenGrokBotConfig({
    DATA_DIR: tmpDir,
    LISTEN_HOST: "127.0.0.1",
    LISTEN_PORT: "0",
    ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
    SANDBOX_ENABLED: "0",
  });

  const auth = new PkceAuthController(config);
  const ledgerDb = new ServerTranscriptLedgerDb({ dataDir: tmpDir });
  const watchHub = new WatchGrokBotTranscriptsHub({
    ledger: ledgerDb,
    heartbeatIntervalMs: 30_000,
  });

  const isolatedWorkerEnv = new Map<string, string>();
  const vault = new IsolatedWriteOnlySecretVault({
    applyIsolatedWorkerEnv: ({ agentId, scope, name, value }) => {
      isolatedWorkerEnv.set(`${agentId}:${scope}:${name}`, value);
    },
  });

  const ownedAgents = new Set<string>(["agent-alpha", "agent-beta", "room-shared"]);
  const wakeCalls: StandaloneHarness["wakeCalls"] = [];
  const persistedAlwaysRules: StandaloneHarness["persistedAlwaysRules"] = [];
  const persistedStandingGrants: StandaloneHarness["persistedStandingGrants"] = [];
  const registeredXPressTokens = new Set<string>();

  let draftHandler: (args: any) => Promise<DraftExecutionOutcome> = async () => ({
    outcome: "sent",
    outcomeSummary: "sent via connector",
  });

  const dispatcher: ConnectRpcDispatcher = {
    unary: {},
    serverStream: {
      "aiserver.v1.GrokBotService/WatchGrokBotTranscripts": async (req, writer, ctx) => {
        const principal = auth.authenticateRequest(ctx.req);
        if (!principal) {
          throw ConnectRpcError.unauthenticated("missing Bearer token");
        }
        await watchHub.handleWatchStream(req as any, writer, ctx);
      },
    },
  };

  const controller = registerApprovalsDraftsController(
    { dispatcher, auth },
    {
      transcriptStore: { ledgerDb, watchHub },
      assertAgentAccess: (agentId, principal) => {
        if (principal.userId !== 1 || !ownedAgents.has(agentId)) {
          throw ConnectRpcError.permissionDenied(`Principal cannot access agent "${agentId}"`);
        }
      },
      persistAutoReviewAlwaysRule: ({ agentId, proposedRule, surface }) => {
        persistedAlwaysRules.push({ agentId, proposedRule, ...(surface ? { surface } : {}) });
      },
      persistConnectorStandingGrant: ({ agentId, serverId, serverName, scope }) => {
        persistedStandingGrants.push({
          agentId,
          ...(serverId ? { serverId } : {}),
          serverName,
          scope,
        });
      },
      draftExecutor: {
        executeDraftSend: (args) => draftHandler(args),
        handleXPressToken: async ({ xPressToken }) => ({
          handled: registeredXPressTokens.has(xPressToken),
        }),
      },
      secretRouter: vault,
      turnWakeDispatcher: {
        dispatchHiddenWakePrompt: async (args) => {
          wakeCalls.push(args);
        },
      },
    },
  );

  const codec = new ConnectCodec();
  const httpServer = new HttpEdgeServer({
    config,
    auth,
    codec,
    dispatcher,
  });
  let port = 0;
  let ownerToken = "";
  try {
    port = await httpServer.listen();
    assert.equal(
      FORBIDDEN_PORTS.has(port),
      false,
      `Ephemeral port ${port} collided with reserved port`,
    );
    ownerToken = await issueTokenOverHttp(httpServer.listenUrl);
  } catch (err) {
    controller.dispose();
    await httpServer.close().catch(() => {});
    await watchHub.close().catch(() => {});
    ledgerDb.close();
    auth.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
  const ownerPrincipal: AuthenticatedPrincipal = {
    userId: 1,
    authId: auth.getDefaultOwnerProfile().authId,
    email: auth.getDefaultOwnerProfile().email,
    sub: auth.getDefaultOwnerProfile().authId,
  };

  return {
    tmpDir,
    baseUrl: httpServer.listenUrl,
    port,
    auth,
    ownerToken,
    ownerPrincipal,
    ledgerDb,
    watchHub,
    vault,
    controller,
    wakeCalls,
    persistedAlwaysRules,
    persistedStandingGrants,
    isolatedWorkerEnv,
    setNextDraftOutcome(next) {
      draftHandler = typeof next === "function" ? next : async () => next;
    },
    registerXPressToken(token: string) {
      registeredXPressTokens.add(token);
    },
    authorizeAgentForOwner(agentId: string) {
      ownedAgents.add(agentId);
    },
    async openWatchCollector(agentId: string, sessionId = "") {
      const generation = ledgerDb.getCurrentGeneration(agentId, sessionId);
      const existingRows = ledgerDb.listTranscriptEntries({ agentId, sessionId, limit: 1000 }).entries;
      const latestUpdatedSeq = existingRows.reduce(
        (maxSeq, r) => (r.updatedSeq > maxSeq ? r.updatedSeq : maxSeq),
        0n,
      );
      const watchReq = new WatchGrokBotTranscriptsRequest({
        cursors: [
          {
            agentId,
            sessionId,
            afterUpdatedSeq: latestUpdatedSeq,
            generation,
          },
        ],
      } as any);
      const abortCtrl = new AbortController();
      const res = await fetch(
        `${httpServer.listenUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/connect+proto",
            "Connect-Protocol-Version": "1",
            Authorization: `Bearer ${ownerToken}`,
          },
          body: Buffer.from(encodeConnectEnvelopeFrame(0, watchReq.toBinary())),
          signal: abortCtrl.signal,
        },
      );
      assert.equal(res.status, 200);
      assert.ok(res.body);

      const frames: any[] = [];
      const decoder = new ConnectEnvelopeDecoder();
      const reader = res.body.getReader();

      const pump = (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const env of decoder.push(value)) {
              if ((env.flags & CONNECT_FLAG_END_STREAM) === 0) {
                frames.push(WatchStreamEventType.fromBinary(env.data));
              }
            }
          }
        } catch {
          // Stream aborted on close()
        }
      })();

      // Wait for connected + initial agentState snapshot frames + subscriber registration
      await waitFor(() => frames.length >= 2, 5_000, 30, "initial WatchGrokBotTranscripts frames");
      await sleep(50);

      return {
        frames,
        async close() {
          abortCtrl.abort();
          await pump;
        },
      };
    },
    async close() {
      controller.dispose();
      await httpServer.close();
      await watchHub.close();
      ledgerDb.close();
      auth.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("M5-I5 Approvals, Outbound Drafts, and Write-Only Secret Cards Controller", () => {
  let harness: StandaloneHarness;

  before(async () => {
    harness = await createStandaloneHarness();
  });

  after(async () => {
    await harness.close();
  });

  it("1. round-trips all 6 RPCs over binary application/proto and application/connect+proto (including skipped tag 7 and non-contiguous draft oneof tags 4, 5, 7, 8, 11)", async () => {
    const agentId = "agent-alpha";

    // Verify skipped tag 7 on ResolveGrokBotAutoReviewApprovalRequest wire encoding
    const fullAutoReq = new ResolveGrokBotAutoReviewApprovalRequest({
      agentId,
      requestId: "req-wire-tag-check",
      resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
      approvalPlatform: "desktop",
      approvedCommand: "echo safe",
      sessionId: "default",
      mcpElicitationContent: '{"ok":true}',
      applyToGroup: true,
      groupRequestIds: ["req-wire-tag-check"],
    } as any);
    const autoWireBytes = fullAutoReq.toBinary();
    const decodedAutoReq = ResolveGrokBotAutoReviewApprovalRequest.fromBinary(autoWireBytes) as any;
    assert.equal(decodedAutoReq.agentId, agentId);
    assert.equal(decodedAutoReq.mcpElicitationContent, '{"ok":true}');
    assert.equal(decodedAutoReq.applyToGroup, true);
    assert.deepEqual(decodedAutoReq.groupRequestIds, ["req-wire-tag-check"]);

    for (const wireMode of ["proto", "connect+proto"] as const) {
      // (1) ResolveGrokBotAutoReviewApproval
      const pendingAuto = harness.controller.requestAutoReviewApproval({
        agentId,
        requestId: `ar-${wireMode}`,
        surface: "box_shell",
        summary: "Run smoke script",
        reason: "Requires shell approval",
        command: "./smoke.sh",
      });
      const autoRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode,
        payload: {
          agentId,
          requestId: `ar-${wireMode}`,
          resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
          approvalPlatform: "desktop",
          approvedCommand: "./smoke.sh --fast",
          sessionId: "default",
        },
      });
      assert.equal(autoRes.status, 200);
      assert.equal((autoRes.message as any)?.dispatched, true);
      const autoDecision = await pendingAuto.waitForDecision;
      assert.equal(autoDecision.approved, true);
      assert.equal(autoDecision.approvedCommand, "./smoke.sh --fast");

      // (2) ResolveGrokBotLocalToolPermission
      const pendingPerm = harness.controller.requestLocalToolPermission({
        agentId,
        entryId: `ltp-entry-${wireMode}`,
        requestId: `ltp-req-${wireMode}`,
        action: "run-desktop-mcp",
        target: "figma-mcp:inspect",
      });
      const permRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotLocalToolPermission",
        reqType: ResolveGrokBotLocalToolPermissionRequest,
        resType: ResolveGrokBotLocalToolPermissionResponse,
        token: harness.ownerToken,
        wireMode,
        payload: {
          agentId,
          entryId: `ltp-entry-${wireMode}`,
          requestId: `ltp-req-${wireMode}`,
          resolution: GrokBotLocalToolPermissionCardResolution.ALLOW_ONCE,
          sessionId: "",
        },
      });
      assert.equal(permRes.status, 200);
      assert.equal((permRes.message as any)?.dispatched, true);
      assert.equal((await pendingPerm.waitForDecision).settledStatus, "allowed");

      // (3) ResolveGrokBotConnectorGrant
      const pendingGrant = harness.controller.requestConnectorGrant({
        agentId,
        entryId: `cg-entry-${wireMode}`,
        requestId: `cg-req-${wireMode}`,
        serverName: "Linear",
        serverId: "linear-mcp",
        toolName: "create_issue",
      });
      const grantRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotConnectorGrant",
        reqType: ResolveGrokBotConnectorGrantRequest,
        resType: ResolveGrokBotConnectorGrantResponse,
        token: harness.ownerToken,
        wireMode,
        payload: {
          agentId,
          requestId: `cg-req-${wireMode}`,
          entryId: `cg-entry-${wireMode}`,
          resolution: GrokBotConnectorGrantResolution.ALLOWED,
        },
      });
      assert.equal(grantRes.status, 200);
      assert.equal((grantRes.message as any)?.dispatched, true);
      assert.equal((await pendingGrant.waitForDecision).settledStatus, "allowed");

      // (4) SendGrokBotDraft across all 5 non-contiguous oneof tags: 4, 5, 7, 8, 11
      const draftVariants: Array<{
        entryId: string;
        cardMessage: DraftCardTranscriptEntry["message"];
        reqDraft: { case: string; value: Record<string, unknown> };
        extraReq?: Record<string, unknown>;
      }> = [
        {
          entryId: `draft-email-${wireMode}`,
          cardMessage: {
            type: "email-draft",
            draft: {
              from: "bot@example.com",
              to: ["eng@example.com"],
              subject: "v0.5.0 Release",
              body: "Initial body",
            },
          },
          reqDraft: {
            case: "email",
            value: {
              from: "bot@example.com",
              to: ["eng@example.com"],
              cc: ["qa@example.com"],
              bcc: ["audit@example.com"],
              subject: "v0.5.0 Release Ready",
              body: "Edited email body",
            },
          },
          extraReq: { shownSignatureHtml: "<p>-- Bot</p>", forwardShown: true },
        },
        {
          entryId: `draft-slack-${wireMode}`,
          cardMessage: {
            type: "slack-draft",
            draft: { workspace: "Acme", target: "#releases", body: "Slack draft v1" },
          },
          reqDraft: {
            case: "slack",
            value: {
              workspace: "Acme",
              target: "#releases",
              thread: "1700000.01",
              body: "Slack draft v2",
            },
          },
        },
        {
          entryId: `draft-meeting-${wireMode}`,
          cardMessage: {
            type: "meeting-chat-draft",
            markInternal: true,
            draft: { meetingId: "mtg-42", meetingTitle: "Sprint Sync", body: "Hello room" },
          },
          reqDraft: {
            case: "meetingChat",
            value: {
              meetingId: "mtg-42",
              meetingTitle: "Sprint Sync",
              body: "Updated meeting note",
              markInternal: true,
            },
          },
        },
        {
          entryId: `draft-imsg-${wireMode}`,
          cardMessage: {
            type: "imessage-draft",
            machineId: "mac-1",
            approvalId: "appr-1",
            draft: { to: "+15550101", recipientName: "Alex", body: "On my way" },
          },
          reqDraft: {
            case: "imessage",
            value: {
              to: "+15550101",
              recipientName: "Alex",
              body: "Arriving in 5m",
              machineId: "mac-1",
              approvalId: "appr-1",
              serverApproved: true,
              sentExternally: false,
            },
          },
        },
        {
          entryId: `draft-sms-${wireMode}`,
          cardMessage: {
            type: "android-sms-draft",
            machineId: "pixel-9",
            draft: { to: "+15550199", recipientName: "Sam", body: "Code deployed" },
          },
          reqDraft: {
            case: "androidSms",
            value: {
              to: "+15550199",
              recipientName: "Sam",
              body: "Code deployed cleanly",
              machineId: "pixel-9",
            },
          },
        },
      ];

      for (const dv of draftVariants) {
        harness.ledgerDb.appendOrUpdateEntry({
          agentId,
          entryId: dv.entryId,
          entryKind: "send-message",
          body: {
            id: dv.entryId,
            kind: "send-message",
            timestampMs: Date.now(),
            message: dv.cardMessage,
          },
        });
        const sendRes = await callUnaryProto({
          baseUrl: harness.baseUrl,
          methodName: "SendGrokBotDraft",
          reqType: SendGrokBotDraftRequest,
          resType: SendGrokBotDraftResponse,
          token: harness.ownerToken,
          wireMode,
          payload: {
            agentId,
            entryId: dv.entryId,
            sessionId: "",
            draft: dv.reqDraft,
            ...(dv.extraReq ?? {}),
          },
        });
        assert.equal(sendRes.status, 200);
        assert.equal((sendRes.message as any)?.accepted, true, `Failed SendGrokBotDraft ${dv.entryId}`);
      }

      // (5) DiscardGrokBotDraft
      const discardEntryId = `draft-discard-${wireMode}`;
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: discardEntryId,
        entryKind: "send-message",
        body: {
          id: discardEntryId,
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "slack-draft",
            draft: { target: "#general", body: "To be discarded" },
          },
        },
      });
      const discardRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "DiscardGrokBotDraft",
        reqType: DiscardGrokBotDraftRequest,
        resType: DiscardGrokBotDraftResponse,
        token: harness.ownerToken,
        wireMode,
        payload: {
          agentId,
          entryId: discardEntryId,
          sessionId: "default",
        },
      });
      assert.equal(discardRes.status, 200);
      assert.equal((discardRes.message as any)?.accepted, true);

      // (6) SubmitGrokBotSecret
      const secretEntryId = `secret-wire-${wireMode}`;
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: secretEntryId,
        entryKind: "send-message",
        body: {
          id: secretEntryId,
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "secret-request",
            secretRequest: {
              label: "WIRE_TEST_TOKEN",
              target: boxEnvSecretTarget("WIRE_TEST_TOKEN"),
            },
          },
        } satisfies SecretRequestCardEntry,
      });
      const secretRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: harness.ownerToken,
        wireMode,
        payload: {
          agentId,
          entryId: secretEntryId,
          value: `sk_wire_secret_${wireMode}_12345678`,
          sessionId: "",
        },
      });
      assert.equal(secretRes.status, 200);
      assert.equal((secretRes.message as any)?.accepted, true);
    }
  });

  it("2. enforces AutoReview, ConnectorGrant, and fail-closed Host-A LocalToolPermission state machines, stale NotFound mapping, RBAC, and sweepStrandedCards", async () => {
    const agentId = "agent-beta";
    const watch = await harness.openWatchCollector(agentId);

    try {
      // Unauthenticated -> 401
      const unauth = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        wireMode: "proto",
        payload: {
          agentId,
          requestId: "any-id",
          resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
        },
      });
      assert.equal(unauth.status, 401);

      // Cross-tenant unauthorized agent -> 403 PermissionDenied
      const crossTenant = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId: "foreign-tenant-agent",
          requestId: "any-id",
          resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
        },
      });
      assert.equal(crossTenant.status, 403);
      assert.equal(crossTenant.errorBody?.code, ConnectCode.PermissionDenied);

      // Stale Auto-Review -> ConnectCode.NotFound (404) without x-sand-unimplemented-scope
      const staleAuto = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          requestId: "non-existent-stale-auto-id",
          resolution: GrokBotAutoReviewApprovalResolution.DENIED,
        },
      });
      assert.equal(staleAuto.status, 404);
      assert.equal(staleAuto.errorBody?.code, ConnectCode.NotFound);
      assert.equal(staleAuto.headers.get("x-sand-unimplemented-scope"), null);

      // Targeted card responder check: wrong user authId -> 403 PermissionDenied; owner authId -> ALWAYS + persist rule
      const wrongTargetAuto = harness.controller.requestAutoReviewApproval({
        agentId,
        requestId: "ar-targeted-other",
        surface: "mcp",
        summary: "Targeted approval",
        reason: "Bound to teammate",
        targeted: {
          forUser: { authId: "other_teammate_auth_id", name: "Teammate" },
          answerAt: { agentId, sessionId: "" },
        },
      });
      const wrongTargetRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          requestId: "ar-targeted-other",
          resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
        },
      });
      assert.equal(wrongTargetRes.status, 403);
      wrongTargetAuto.cancel("interrupted");

      // Batched group ALWAYS approval + rule persistence + idempotent retry
      const group1 = harness.controller.requestAutoReviewApproval({
        agentId,
        entryId: "ar-grp-entry-1",
        requestId: "ar-grp-1",
        surface: "box_shell",
        summary: "Run test 1",
        reason: "Batch check",
        proposedRule: "npm test *",
        targeted: {
          forUser: { authId: harness.ownerPrincipal.authId, name: "Owner" },
          answerAt: { agentId, sessionId: "" },
        },
      });
      const group2 = harness.controller.requestAutoReviewApproval({
        agentId,
        entryId: "ar-grp-entry-2",
        requestId: "ar-grp-2",
        surface: "box_shell",
        summary: "Run test 2",
        reason: "Batch check",
      });
      const createdSeq1 = group1.entryRecord.seq;
      const createdUpd1 = group1.entryRecord.updatedSeq;

      const batchRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId,
          requestId: "ar-grp-1",
          resolution: GrokBotAutoReviewApprovalResolution.ALWAYS,
          applyToGroup: true,
          groupRequestIds: ["ar-grp-1", "ar-grp-2"],
        },
      });
      assert.equal(batchRes.status, 200);
      assert.equal((batchRes.message as any)?.dispatched, true);
      assert.equal((await group1.waitForDecision).resolution, "always");
      assert.equal((await group2.waitForDecision).resolution, "always");
      assert.equal(
        harness.persistedAlwaysRules.some(
          (r) => r.agentId === agentId && r.proposedRule === "npm test *",
        ),
        true,
      );

      // Idempotent retry on settled requestId
      const retryAuto = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          requestId: "ar-grp-1",
          resolution: GrokBotAutoReviewApprovalResolution.ALWAYS,
        },
      });
      assert.equal(retryAuto.status, 200);
      assert.equal((retryAuto.message as any)?.dispatched, true);

      // Standing ConnectorGrant (ALWAYS_THIS_BOT & SKIPPED & stale refusal)
      assert.equal(
        harness.controller.hasStandingConnectorGrant({
          agentId,
          serverId: "github-mcp",
          serverName: "GitHub",
        }),
        false,
      );
      const cgStanding = harness.controller.requestConnectorGrant({
        agentId,
        entryId: "cg-standing-entry",
        requestId: "cg-standing-req",
        serverName: "GitHub",
        serverId: "github-mcp",
        toolName: "create_pull_request",
        standingScope: "this_bot",
      });
      const cgRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotConnectorGrant",
        reqType: ResolveGrokBotConnectorGrantRequest,
        resType: ResolveGrokBotConnectorGrantResponse,
        token: harness.ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId,
          requestId: "cg-standing-req",
          resolution: GrokBotConnectorGrantResolution.ALWAYS_THIS_BOT,
        },
      });
      assert.equal(cgRes.status, 200);
      assert.equal((cgRes.message as any)?.dispatched, true);
      assert.equal((await cgStanding.waitForDecision).remembered, "this_bot");
      assert.equal(
        harness.controller.hasStandingConnectorGrant({
          agentId,
          serverId: "github-mcp",
          serverName: "GitHub",
        }),
        true,
      );
      assert.equal(
        harness.controller.hasStandingConnectorGrant({
          agentId: "agent-alpha",
          serverId: "github-mcp",
          serverName: "GitHub",
        }),
        false,
      );

      const staleCg = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotConnectorGrant",
        reqType: ResolveGrokBotConnectorGrantRequest,
        resType: ResolveGrokBotConnectorGrantResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          requestId: "unknown-cg-req",
          resolution: GrokBotConnectorGrantResolution.SKIPPED,
        },
      });
      assert.equal(staleCg.status, 200);
      assert.equal((staleCg.message as any)?.dispatched, false);
      assert.equal((staleCg.message as any)?.refusal?.failureCode, "connector-grant/stale");

      // Fail-Closed Host-A LocalToolPermission:
      // 1) Imported/stranded pending card without coordinator heals in-place to "expired" (never executes on Host-A)
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: "ltp-host-a-stranded",
        entryKind: "send-message",
        body: {
          id: "ltp-host-a-stranded",
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "local-tool-permission",
            ask: {
              requestId: "ltp-stranded-req",
              action: "run-command",
              target: "uname -a",
              status: "pending",
            },
          },
        } satisfies LocalToolPermissionCardEntry,
      });
      const healPermRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotLocalToolPermission",
        reqType: ResolveGrokBotLocalToolPermissionRequest,
        resType: ResolveGrokBotLocalToolPermissionResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          entryId: "ltp-host-a-stranded",
          requestId: "ltp-stranded-req",
          resolution: GrokBotLocalToolPermissionCardResolution.ALWAYS,
        },
      });
      assert.equal(healPermRes.status, 200);
      assert.equal((healPermRes.message as any)?.dispatched, true);
      const healedRow = harness.ledgerDb
        .listTranscriptEntries({ agentId })
        .entries.find((e) => e.entryId === "ltp-host-a-stranded")!;
      assert.equal(JSON.parse(textDecoder.decode(healedRow.body)).message.ask.status, "expired");

      // 2) Unknown stale LocalToolPermission returns refusal "local-tool-permission/stale"
      const stalePerm = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "ResolveGrokBotLocalToolPermission",
        reqType: ResolveGrokBotLocalToolPermissionRequest,
        resType: ResolveGrokBotLocalToolPermissionResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          entryId: "missing-ltp-entry",
          requestId: "missing-ltp-req",
          resolution: GrokBotLocalToolPermissionCardResolution.DENY,
        },
      });
      assert.equal(stalePerm.status, 200);
      assert.equal((stalePerm.message as any)?.dispatched, false);
      assert.equal((stalePerm.message as any)?.refusal?.failureCode, "local-tool-permission/stale");

      // expirePendingForAgent & sweepStrandedCards recovery
      const toExpireCg = harness.controller.requestConnectorGrant({
        agentId,
        entryId: "cg-expire-entry",
        requestId: "cg-expire-req",
        serverName: "Notion",
      });
      const expiredCount = harness.controller.expirePendingForAgent(agentId, {
        interruptedBy: { name: "Owner" },
      });
      assert.ok(expiredCount >= 1);
      await assert.rejects(
        () => toExpireCg.waitForDecision,
        (err: unknown) => err instanceof ApprovalCardExpiredError && err.code === "interrupted",
      );

      // Seed stranded pending approval + stranded "sending" draft, then run sweepStrandedCards
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: "stranded-ar-boot",
        entryKind: "send-message",
        body: {
          id: "stranded-ar-boot",
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "auto-review-approval",
            approval: {
              requestId: "stranded-ar-boot-req",
              surface: "box_shell",
              summary: "Stranded command",
              reason: "Server restarted",
              status: "pending",
            },
          },
        } satisfies AutoReviewApprovalCardEntry,
      });
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: "stranded-draft-sending",
        entryKind: "send-message",
        body: {
          id: "stranded-draft-sending",
          kind: "send-message",
          timestampMs: Date.now(),
          draftSendState: "sending",
          message: {
            type: "slack-draft",
            draft: { target: "#ops", body: "In-flight before restart" },
          },
        } satisfies DraftCardTranscriptEntry,
      });

      const sweptCount = harness.controller.sweepStrandedCards([agentId]);
      assert.equal(sweptCount, 2);

      const finalEntries = harness.ledgerDb.listTranscriptEntries({ agentId }).entries;
      const arGrp1Row = finalEntries.find((e) => e.entryId === "ar-grp-entry-1")!;
      assert.equal(arGrp1Row.seq, createdSeq1, "In-place update must preserve seq");
      assert.ok(arGrp1Row.updatedSeq > createdUpd1, "In-place update must increment updated_seq");

      const sweptArBody = JSON.parse(
        textDecoder.decode(finalEntries.find((e) => e.entryId === "stranded-ar-boot")!.body),
      );
      assert.equal(sweptArBody.message.approval.status, "expired");

      const sweptDraftBody = JSON.parse(
        textDecoder.decode(finalEntries.find((e) => e.entryId === "stranded-draft-sending")!.body),
      );
      assert.equal(sweptDraftBody.draftSendState, "unconfirmed");

      // Confirm WatchGrokBotTranscripts pushed live delta frames with increasing updatedSeq
      await waitFor(
        () =>
          watch.frames.some((f) =>
            extractEntriesFromWatchFrame(f).some((e) => e.entryId === "ar-grp-entry-1"),
          ),
        5_000,
        40,
        "WatchGrokBotTranscripts live rows frame for ar-grp-entry-1",
      );
    } finally {
      await watch.close();
    }
  });

  it("3. drives outbound draft state machine (edited send, staging draft-created, needs-auth retry, unconfirmed, discard, and x_press_token fallback)", async () => {
    const agentId = "agent-alpha";
    const wakeStartIdx = harness.wakeCalls.length;

    // (A) Needs-auth keeps user edits and reverts draftSendState to undefined so user can retry -> Sent
    const retryDraftId = "draft-retry-flow";
    const createdRec = harness.ledgerDb.appendOrUpdateEntry({
      agentId,
      entryId: retryDraftId,
      entryKind: "send-message",
      body: {
        id: retryDraftId,
        kind: "send-message",
        timestampMs: Date.now(),
        message: {
          type: "slack-draft",
          draft: { workspace: "Prod", target: "#incidents", body: "Original model text" },
        },
      } satisfies DraftCardTranscriptEntry,
    });

    harness.setNextDraftOutcome({ outcome: "needs-auth", serverName: "Slack" });
    const needsAuthRes = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "connect+proto",
      payload: {
        agentId,
        entryId: retryDraftId,
        sessionId: "",
        draft: {
          case: "slack",
          value: { workspace: "Prod", target: "#incidents", body: "User edited incident update" },
        },
      },
    });
    assert.equal((needsAuthRes.message as any)?.accepted, false);
    assert.equal((needsAuthRes.message as any)?.refusal?.failureCode, "draft-send/refused");

    const afterNeedsAuthRow = harness.ledgerDb
      .listTranscriptEntries({ agentId })
      .entries.find((e) => e.entryId === retryDraftId)!;
    const afterNeedsAuthBody = JSON.parse(textDecoder.decode(afterNeedsAuthRow.body));
    assert.equal(afterNeedsAuthBody.draftSendState, undefined, "Card must return to editable state");
    assert.equal(afterNeedsAuthBody.message.draft.body, "User edited incident update");

    // Retry succeeds -> "sent" + wake prompt notes "after editing it"
    harness.setNextDraftOutcome({ outcome: "sent", outcomeSummary: "posted to #incidents" });
    const sentRes = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "connect+proto",
      payload: {
        agentId,
        entryId: retryDraftId,
        sessionId: "",
        draft: {
          case: "slack",
          value: { workspace: "Prod", target: "#incidents", body: "User edited incident update" },
        },
      },
    });
    assert.equal((sentRes.message as any)?.accepted, true);

    // Double-send & discard-after-sent idempotency guards
    const doubleSend = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "proto",
      payload: {
        agentId,
        entryId: retryDraftId,
        sessionId: "",
        draft: {
          case: "slack",
          value: { workspace: "Prod", target: "#incidents", body: "Duplicate send" },
        },
      },
    });
    assert.equal((doubleSend.message as any)?.accepted, false);

    const discardAfterSent = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "DiscardGrokBotDraft",
      reqType: DiscardGrokBotDraftRequest,
      resType: DiscardGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "proto",
      payload: { agentId, entryId: retryDraftId, sessionId: "" },
    });
    assert.equal((discardAfterSent.message as any)?.accepted, false);

    const settledRow = harness.ledgerDb
      .listTranscriptEntries({ agentId })
      .entries.find((e) => e.entryId === retryDraftId)!;
    assert.equal(settledRow.seq, createdRec.seq);
    assert.ok(settledRow.updatedSeq > afterNeedsAuthRow.updatedSeq);
    assert.equal(JSON.parse(textDecoder.decode(settledRow.body)).draftSendState, "sent");

    const latestWake = harness.wakeCalls.slice(wakeStartIdx).find((w) => w.reason === "draft_sent");
    assert.ok(latestWake, "Expected draft_sent hidden wake prompt");
    assert.match(latestWake!.hiddenPrompt, /after editing it/);
    assert.match(latestWake!.hiddenPrompt, /<sent_draft>/);

    // (B) Staging partial completion ("draft-created")
    const stagedId = "draft-staged-email";
    harness.ledgerDb.appendOrUpdateEntry({
      agentId,
      entryId: stagedId,
      entryKind: "send-message",
      body: {
        id: stagedId,
        kind: "send-message",
        timestampMs: Date.now(),
        message: {
          type: "email-draft",
          draft: { from: "", to: ["ops@example.com"], subject: "Report", body: "Staged body" },
        },
      },
    });
    harness.setNextDraftOutcome({
      outcome: "draft-created",
      outcomeSummary: "saved as Gmail draft",
    });
    const stagedRes = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "proto",
      payload: {
        agentId,
        entryId: stagedId,
        sessionId: "",
        draft: {
          case: "email",
          value: { from: "", to: ["ops@example.com"], subject: "Report", body: "Staged body" },
        },
      },
    });
    assert.equal((stagedRes.message as any)?.accepted, true);
    const stagedRow = harness.ledgerDb
      .listTranscriptEntries({ agentId })
      .entries.find((e) => e.entryId === stagedId)!;
    assert.equal(JSON.parse(textDecoder.decode(stagedRow.body)).draftSendState, "draft-created");

    // (C) Unregistered x_press_token MUST return { accepted: false } with refusal === undefined
    const unregisteredXSend = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "connect+proto",
      payload: {
        agentId,
        entryId: "x-rich-card-entry",
        sessionId: "",
        xPressToken: "unregistered-x-token-999",
      },
    });
    assert.equal(unregisteredXSend.status, 200);
    assert.equal((unregisteredXSend.message as any)?.accepted, false);
    assert.equal((unregisteredXSend.message as any)?.refusal, undefined);

    const unregisteredXDiscard = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "DiscardGrokBotDraft",
      reqType: DiscardGrokBotDraftRequest,
      resType: DiscardGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "connect+proto",
      payload: {
        agentId,
        entryId: "x-rich-card-entry",
        sessionId: "",
        xPressToken: "unregistered-x-token-999",
      },
    });
    assert.equal(unregisteredXDiscard.status, 200);
    assert.equal((unregisteredXDiscard.message as any)?.accepted, false);
    assert.equal((unregisteredXDiscard.message as any)?.refusal, undefined);

    // Registered x_press_token transitions embedded card state to "sent"
    harness.ledgerDb.appendOrUpdateEntry({
      agentId,
      entryId: "x-rich-card-registered",
      entryKind: "send-message",
      body: {
        id: "x-rich-card-registered",
        kind: "send-message",
        timestampMs: Date.now(),
        message: {
          type: "text",
          content: "Here is your X post draft:",
          cards: [{ type: "x-draft", pressToken: "valid-x-tok-1", state: "draft", text: "Ship v0.5.0!" }],
        },
      },
    });
    harness.registerXPressToken("valid-x-tok-1");
    const regXRes = await callUnaryProto({
      baseUrl: harness.baseUrl,
      methodName: "SendGrokBotDraft",
      reqType: SendGrokBotDraftRequest,
      resType: SendGrokBotDraftResponse,
      token: harness.ownerToken,
      wireMode: "proto",
      payload: {
        agentId,
        entryId: "x-rich-card-registered",
        sessionId: "",
        xPressToken: "valid-x-tok-1",
      },
    });
    assert.equal((regXRes.message as any)?.accepted, true);
    const xRow = harness.ledgerDb
      .listTranscriptEntries({ agentId })
      .entries.find((e) => e.entryId === "x-rich-card-registered")!;
    assert.equal(JSON.parse(textDecoder.decode(xRow.body)).message.cards[0].state, "sent");

    // Reset default draft outcome
    harness.setNextDraftOutcome({ outcome: "sent", outcomeSummary: "sent" });
  });

  it("4. validates SubmitGrokBotSecret names/values, encrypts in write-only vault, and guarantees ZERO plaintext leakage across transcript, Watch frames, wake prompts, logs, and Host-A process.env", async () => {
    const agentId = "agent-alpha";
    const watch = await harness.openWatchCollector(agentId);

    // Direct unit assertions on grok-bot-secrets validation rules
    assert.deepEqual(validateGrokBotSecretName(""), { kind: "empty" });
    assert.deepEqual(validateGrokBotSecretName("lowercase_key"), { kind: "format" });
    assert.deepEqual(validateGrokBotSecretName("PATH"), { kind: "reserved-name", name: "PATH" });
    assert.deepEqual(validateGrokBotSecretName("SAND_INTERNAL_TOKEN"), {
      kind: "reserved-prefix",
      prefix: "SAND_",
    });
    assert.deepEqual(validateGrokBotSecretName("MY_CURSOR_SANDBOX_VAR"), {
      kind: "reserved-sandbox",
    });
    assert.equal(validateGrokBotSecretName("STRIPE_LIVE_API_KEY"), null);

    assert.deepEqual(validateGrokBotSecretValue("short7"), { kind: "short" });
    assert.deepEqual(validateGrokBotSecretValue("x".repeat(4097)), { kind: "long" });
    assert.equal(validateGrokBotSecretValue("sk_live_valid_secret_value_123"), null);

    const capturedLogs: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => capturedLogs.push(args.map(String).join(" "));

    const SENSITIVE_PLAINTEXT = "sk_live_ZERO_LEAK_CANARY_99441122aabbccdd";

    try {
      // Reserved target name card -> refused
      harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: "secret-reserved-card",
        entryKind: "send-message",
        body: {
          id: "secret-reserved-card",
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "secret-request",
            secretRequest: {
              label: "SAND_FORBIDDEN",
              target: boxEnvSecretTarget("SAND_FORBIDDEN"),
            },
          },
        } satisfies SecretRequestCardEntry,
      });
      const reservedRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: harness.ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId,
          entryId: "secret-reserved-card",
          value: SENSITIVE_PLAINTEXT,
          sessionId: "",
        },
      });
      assert.equal((reservedRes.message as any)?.accepted, false);
      assert.equal(
        (reservedRes.message as any)?.refusal?.failureCode,
        "secret-request/save-refused",
      );

      // Valid card: first reject short value (card remains open), then accept full secret
      const secretCardId = "secret-stripe-live";
      const createdSecretRec = harness.ledgerDb.appendOrUpdateEntry({
        agentId,
        entryId: secretCardId,
        entryKind: "send-message",
        body: {
          id: secretCardId,
          kind: "send-message",
          timestampMs: Date.now(),
          message: {
            type: "secret-request",
            secretRequest: {
              label: "STRIPE_LIVE_API_KEY",
              description: "Required for billing webhook signature verification",
              target: boxEnvSecretTarget("STRIPE_LIVE_API_KEY"),
            },
          },
        } satisfies SecretRequestCardEntry,
      });

      const tooShortRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          entryId: secretCardId,
          value: "abc12",
          sessionId: "",
        },
      });
      assert.equal((tooShortRes.message as any)?.accepted, false);
      assert.equal(
        (tooShortRes.message as any)?.refusal?.failureCode,
        "secret-request/save-refused",
      );

      const stillOpenRow = harness.ledgerDb
        .listTranscriptEntries({ agentId })
        .entries.find((e) => e.entryId === secretCardId)!;
      assert.equal(JSON.parse(textDecoder.decode(stillOpenRow.body)).secretProvided, undefined);

      // Now submit real canary secret
      const okRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: harness.ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId,
          entryId: secretCardId,
          value: `  ${SENSITIVE_PLAINTEXT}  `,
          sessionId: "",
        },
      });
      assert.equal(okRes.status, 200);
      assert.equal((okRes.message as any)?.accepted, true);

      // Idempotent second call
      const idemRes = await callUnaryProto({
        baseUrl: harness.baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: harness.ownerToken,
        wireMode: "proto",
        payload: {
          agentId,
          entryId: secretCardId,
          value: "different_ignored_on_settled_card_1234",
          sessionId: "",
        },
      });
      assert.equal((idemRes.message as any)?.accepted, true);

      // Verify in-place (seq, entry_id) preservation and updated_seq increment
      const settledSecretRow = harness.ledgerDb
        .listTranscriptEntries({ agentId })
        .entries.find((e) => e.entryId === secretCardId)!;
      assert.equal(settledSecretRow.seq, createdSecretRec.seq);
      assert.ok(settledSecretRow.updatedSeq > createdSecretRec.updatedSeq);
      const settledSecretJsonStr = textDecoder.decode(settledSecretRow.body);
      const settledSecretBody = JSON.parse(settledSecretJsonStr);
      assert.equal(settledSecretBody.secretProvided, true);
      assert.equal(settledSecretBody.wakeOutcomeUnseen, true);

      // Wait for WatchGrokBotTranscripts delta
      await waitFor(
        () =>
          watch.frames.some((f) =>
            extractEntriesFromWatchFrame(f).some((e) => {
              if (e.entryId !== secretCardId) return false;
              try {
                return JSON.parse(e.bodyText)?.secretProvided === true;
              } catch {
                return false;
              }
            }),
          ),
        5_000,
        40,
        "WatchGrokBotTranscripts secretProvided delta",
      );

      // Vault & isolated worker env verification + output redaction
      assert.equal(
        harness.vault.hasSecret(agentId, boxEnvSecretTarget("STRIPE_LIVE_API_KEY")),
        true,
      );
      assert.equal(
        harness.isolatedWorkerEnv.get(`${agentId}:box-env:STRIPE_LIVE_API_KEY`),
        SENSITIVE_PLAINTEXT,
      );
      assert.equal(
        harness.vault.redactOutput(`curl -H "Authorization: Bearer ${SENSITIVE_PLAINTEXT}"`),
        'curl -H "Authorization: Bearer [REDACTED]"',
      );

      // STRICT ZERO-PLAINTEXT ASSERTIONS
      // 1) Host-A process.env untouched
      assert.equal(process.env.STRIPE_LIVE_API_KEY, undefined);
      assert.equal(
        Object.values(process.env).some((v) => typeof v === "string" && v.includes(SENSITIVE_PLAINTEXT)),
        false,
      );
      // 2) Zero occurrences across ALL transcript entries in SQLite ledger
      for (const row of harness.ledgerDb.listTranscriptEntries({ agentId, limit: 1000 }).entries) {
        assert.equal(
          textDecoder.decode(row.body).includes(SENSITIVE_PLAINTEXT),
          false,
          `Plaintext leaked in transcript row ${row.entryId}`,
        );
      }
      // 3) Zero occurrences in WatchGrokBotTranscripts wire frames
      for (const frame of watch.frames) {
        assert.equal(
          JSON.stringify(frame.toJson()).includes(SENSITIVE_PLAINTEXT),
          false,
          "Plaintext leaked in WatchGrokBotTranscripts frame",
        );
      }
      // 4) Zero occurrences in wake prompts
      const secretWake = harness.wakeCalls.find((w) => w.reason === "secret_provided");
      assert.ok(secretWake, "Expected secret_provided hidden wake prompt");
      for (const wake of harness.wakeCalls) {
        assert.equal(
          wake.hiddenPrompt.includes(SENSITIVE_PLAINTEXT),
          false,
          "Plaintext leaked in hidden wake prompt",
        );
      }
      // 5) Zero occurrences in logs
      assert.equal(
        capturedLogs.some((line) => line.includes(SENSITIVE_PLAINTEXT)),
        false,
        "Plaintext leaked in console logs",
      );
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      await watch.close();
    }
  });

  it("5. renders and drives real approval, connector-grant, outbound Slack draft, and write-only secret cards in unmodified Grok Bot 1.17.0 desktop client (Xvfb :163..:175)", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected Grok Bot binary at ${GROK_BOT_BIN}`);

    const displayNum = findFreeDisplay(163, 175);
    assert.ok(
      displayNum >= 163 && displayNum <= 175,
      `Display :${displayNum} must strictly fall within exclusive range :163..:175`,
    );
    const display = `:${displayNum}`;

    const e2eDataDir = fs.mkdtempSync(`/tmp/ogbs-m5-i5-e2e-srv-${displayNum}-`);
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5-i5-e2e-cli-${displayNum}-`);

    let service: RunningOpenGrokBotService | undefined;
    let e2eController: ApprovalsDraftsControllerHandle | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      const config = loadOpenGrokBotConfig({
        DATA_DIR: e2eDataDir,
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        SANDBOX_ENABLED: "0",
      });

      service = await bootOpenGrokBotService(config);
      assert.equal(
        FORBIDDEN_PORTS.has(service.port),
        false,
        `Service port ${service.port} must avoid reserved ports`,
      );

      const sessionStore = (service.host.extensions as any).api(
        portedCore.HostExtensions.Session,
      ).store;
      const e2eVault = new IsolatedWriteOnlySecretVault();

      // Mount our single-responsibility ApprovalsDraftsController onto live OpenGrokBotService
      e2eController = registerApprovalsDraftsController(
        {
          dispatcher: (service.httpServer as any).dispatcher,
          auth: service.auth,
        },
        {
          transcriptStore: {
            ledgerDb: service.ledgerDb,
            watchHub: service.watchHub,
            mirrorEntryUpdateToHostDb: async ({ agentId, entryId, updatedBody }) => {
              await sessionStore.withAgentDb(agentId, async (db: PortedCoreNamespace.SandAgentDb) => {
                db.updateTranscriptEntry(entryId, () => updatedBody as any);
              });
            },
          },
          assertAgentAccess: (agentId, principal) => {
            if (!agentId || principal.userId !== 1) {
              throw ConnectRpcError.permissionDenied("Not authorized for agent");
            }
          },
          draftExecutor: {
            executeDraftSend: async () => ({
              outcome: "sent",
              outcomeSummary: "posted to #release-announcements",
            }),
          },
          secretRouter: e2eVault,
        },
      );

      const baseUrl = service.listenUrl;
      const ownerToken = await issueTokenOverHttp(baseUrl);

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
        {},
        ownerToken,
      );

      // Seed 5 companion 1:1 bots so Grok Bot 1.17.0 renders the full 280px vertical conversation sidebar
      for (const companionName of [
        "AutoReview Shell Policy",
        "MCP Connector Grants",
        "Outbound Email & Slack Drafts",
        "Write-Only Secret Vault",
        "Host-A Fail-Closed Guard",
      ]) {
        const compRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
          { name: companionName },
          ownerToken,
        );
        assert.equal(compRes.status, 200);
        await sleep(15);
      }

      // Create and pin our primary 1:1 Main Bot (single avatar + Main Bot star badge, zero ghost bubbles)
      const createdMainRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          name: "Release Security Ops",
          description: "M5-I5 approvals, outbound drafts, and write-only secrets",
          avatarColor: "#10b981",
        },
        ownerToken,
      );
      assert.equal(createdMainRes.status, 200);
      const mainAgentId = String(
        createdMainRes.data.agent.agentId || createdMainRes.data.agent.id,
      );

      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: mainAgentId },
        ownerToken,
      );
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
        { pinnedAgents: { agentIds: [] }, hasSeenOnboarding: true },
        ownerToken,
      );

      // Seed 1:1 conversation entries in SandAgentDb -> published cleanly to ServerTranscriptLedgerDb
      const baseTs = Date.now() - 25_000;
      const secretCardEntry: SecretRequestCardEntry = {
        id: "m5i5-card-secret",
        kind: "send-message",
        timestampMs: baseTs + 2_000,
        message: {
          type: "secret-request",
          secretRequest: {
            label: "STRIPE_WEBHOOK_SECRET",
            description: "Write-only signing secret stored in isolated sandbox vault.",
            target: boxEnvSecretTarget("STRIPE_WEBHOOK_SECRET"),
          },
        },
      };
      const connectorGrantEntry: ConnectorGrantCardEntry = {
        id: "m5i5-card-grant",
        kind: "send-message",
        timestampMs: baseTs + 4_000,
        message: {
          type: "connector-grant",
          ask: {
            requestId: "m5i5-grant-req-1",
            serverName: "GitHub Releases MCP",
            serverId: "github-releases-mcp",
            toolName: "publish_release_tag",
            status: "pending",
            standingScope: "this_bot",
          },
        },
      };
      const slackDraftEntry: DraftCardTranscriptEntry = {
        id: "m5i5-card-slack-draft",
        kind: "send-message",
        timestampMs: baseTs + 6_000,
        message: {
          type: "slack-draft",
          draft: {
            workspace: "OpenGrok Engineering",
            target: "#release-announcements",
            body: "OpenGrokBotService v0.5.0 is ready: binary-verified approvals, outbound draft cards, and zero-leak secret vault checks passed.",
          },
        },
      };

      await sessionStore.withAgentDb(mainAgentId, async (db: PortedCoreNamespace.SandAgentDb) => {
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: "m5i5-user-prompt",
            role: "user",
            content:
              "Rotate STRIPE_WEBHOOK_SECRET, authorize GitHub Releases MCP, stage the #release-announcements Slack post, and request shell verification approval.",
            timestampMs: baseTs,
          } as any,
          secretCardEntry as any,
          connectorGrantEntry as any,
          slackDraftEntry as any,
        ]);
      });

      await (service.host.extensions as any).api?.("transcript-publish")?.sweepAndFlushAll?.();
      await waitFor(
        () => service!.ledgerDb.listTranscriptEntries({ agentId: mainAgentId }).entries.length >= 4,
        6_000,
        50,
        "seeded M5-I5 cards published to ServerTranscriptLedgerDb",
      );

      // Register live in-turn Auto-Review approval card via controller handle (with command & Always allow rule)
      const pendingAutoCard = e2eController.requestAutoReviewApproval({
        agentId: mainAgentId,
        entryId: "m5i5-card-autoreview",
        requestId: "m5i5-autoreview-req-1",
        surface: "box_shell",
        summary: "Run production release verification suite",
        reason: "Executes release smoke checks inside isolated worker sandbox.",
        command: "./scripts/verify-release.sh --version v0.5.0 --strict",
        proposedRule: "./scripts/verify-release.sh *",
      });

      // Launch exclusive Xvfb (:163..:175, 1440x900x24) and real unmodified Grok Bot 1.17.0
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
          "--disable-dev-shm-usage",
          "--password-store=basic",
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
          for (const keySeq of [["Return"], ["Tab", "Return"]]) {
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
        "Grok Bot 1.17.0 /loginDeepControl challenge",
      );

      const loginUrl = findOpenedLoginUrl();
      if (loginUrl) {
        const getPage = await fetch(loginUrl);
        assert.equal(getPage.status, 200);
        const u = new URL(loginUrl);
        const approve = await fetch(`${baseUrl}/loginDeepControl`, {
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

      // Focus main window and select the top 1:1 Main Bot in the left vertical session sidebar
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

      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "92", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      await waitFor(
        () =>
          service!
            .httpServer.getRecordedRequests()
            .slice(recordedOffset)
            .some((r) => r.url.includes("ListGrokBotTranscriptEntries") && r.statusCode === 200),
        10_000,
        120,
        "Grok Bot 1.17.0 ListGrokBotTranscriptEntries 200 OK",
      );
      await sleep(900);

      // Drive live ConnectRPC SubmitGrokBotSecret while Grok Bot 1.17.0 is watching via WatchGrokBotTranscripts!
      const liveSecretRes = await callUnaryProto({
        baseUrl,
        methodName: "SubmitGrokBotSecret",
        reqType: SubmitGrokBotSecretRequest,
        resType: SubmitGrokBotSecretResponse,
        token: ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId: mainAgentId,
          entryId: "m5i5-card-secret",
          value: "whsec_live_e2e_secret_9876543210abcdef",
          sessionId: "",
        },
      });
      assert.equal(liveSecretRes.status, 200);
      assert.equal((liveSecretRes.message as any)?.accepted, true);
      assert.equal(process.env.STRIPE_WEBHOOK_SECRET, undefined);

      // Park cursor cleanly away from hover tooltips so UI renders crisp native cards
      execFileSync("/usr/bin/xdotool", ["mousemove", "76", "850"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(1800);

      // Assert zero HTTP 5xx anywhere and zero >=400 errors on any ConnectRPC /aiserver.v1.* endpoint
      const failedEdgeReqs = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter(
          (r) =>
            r.statusCode >= 500 ||
            (r.url.startsWith("/aiserver.v1.") && r.statusCode >= 400),
        );
      assert.deepEqual(
        failedEdgeReqs,
        [],
        `Expected 0 ConnectRPC errors or 5xx responses during real Grok Bot 1.17.0 session, got ${JSON.stringify(failedEdgeReqs)}`,
      );

      fs.mkdirSync(path.dirname(WORKTREE_SCREENSHOT_PATH), { recursive: true });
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
        `Expected ${SCREENSHOT_REL} > 35KB, got ${shotStat.size} bytes`,
      );

      fs.mkdirSync(path.dirname(MAIN_REPO_SCREENSHOT_PATH), { recursive: true });
      if (path.resolve(WORKTREE_SCREENSHOT_PATH) !== path.resolve(MAIN_REPO_SCREENSHOT_PATH)) {
        fs.copyFileSync(WORKTREE_SCREENSHOT_PATH, MAIN_REPO_SCREENSHOT_PATH);
      }

      // After capturing the multi-card screenshot (settled secret-request + pending connector-grant +
      // interactive slack-draft + interactive auto-review-approval), drive live RPC settlement on the
      // remaining cards as well to verify 100% end-to-end live controller execution!
      const liveDraftSend = await callUnaryProto({
        baseUrl,
        methodName: "SendGrokBotDraft",
        reqType: SendGrokBotDraftRequest,
        resType: SendGrokBotDraftResponse,
        token: ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId: mainAgentId,
          entryId: "m5i5-card-slack-draft",
          sessionId: "",
          draft: {
            case: "slack",
            value: {
              workspace: "OpenGrok Engineering",
              target: "#release-announcements",
              body: "OpenGrokBotService v0.5.0 is ready: binary-verified approvals, outbound draft cards, and zero-leak secret vault checks passed.",
            },
          },
        },
      });
      assert.equal((liveDraftSend.message as any)?.accepted, true);

      const liveAutoApprove = await callUnaryProto({
        baseUrl,
        methodName: "ResolveGrokBotAutoReviewApproval",
        reqType: ResolveGrokBotAutoReviewApprovalRequest,
        resType: ResolveGrokBotAutoReviewApprovalResponse,
        token: ownerToken,
        wireMode: "connect+proto",
        payload: {
          agentId: mainAgentId,
          requestId: "m5i5-autoreview-req-1",
          resolution: GrokBotAutoReviewApprovalResolution.APPROVED,
          approvalPlatform: "desktop",
        },
      });
      assert.equal((liveAutoApprove.message as any)?.dispatched, true);
      assert.equal((await pendingAutoCard.waitForDecision).approved, true);
    } finally {
      killOwnedProcess(grokProc, true);
      killOwnedProcess(xvfb, true);
      e2eController?.dispose();
      if (service) {
        await service.shutdown();
      }
      fs.rmSync(clientTmp, { recursive: true, force: true });
      fs.rmSync(e2eDataDir, { recursive: true, force: true });
    }
  });
});
