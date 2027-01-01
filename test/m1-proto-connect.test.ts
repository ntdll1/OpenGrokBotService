import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { MethodKind, ScalarType, Timestamp, toPlainMessage } from "@bufbuild/protobuf";
import type { AnyMessage, MessageType } from "@bufbuild/protobuf";
import * as Desc from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectCode,
  ConnectCodec,
  ConnectEnvelopeDecoder,
  ConnectRpcError,
  decodeConnectEnvelopes,
  packConnectEnvelope,
  unpackConnectEnvelope,
} from "../src/ogbs/proto/connect-framing.ts";
import { captureUrlOnIsolatedXvfb, findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const requireCjs = createRequire(import.meta.url);
const ASAR_117_DIST = "/home/box/.openclaw/workspace/grok117-bridge/asar-1.17/dist";

interface ParityRecord {
  readonly label: string;
  readonly typeName: string;
  readonly byteLength: number;
  readonly hexPrefix: string;
  readonly exactMatch: boolean;
}

const watchFrameParityRecords: ParityRecord[] = [];
const rpcMessageParityRecords: ParityRecord[] = [];
const httpVerificationSummary: string[] = [];

interface Client117ReferenceTypes {
  readonly toPlainMessage: (msg: unknown) => unknown;
  readonly SendGrokBotUserMessageResponse: MessageType<AnyMessage>;
  readonly EnsureSandBoxResponse: MessageType<AnyMessage>;
  readonly GrokBotTranscriptWatchFrame: MessageType<AnyMessage>;
  readonly ListGrokBotTranscriptEntriesResponse: MessageType<AnyMessage>;
}

let cachedClient117: Client117ReferenceTypes | undefined;

/**
 * Loads the unmodified official 1.17.0 client protobuf classes (read-only) from:
 *  - electron-main/proto.cjs + electron-main/proto-cold.cjs
 *  - node-agent-coordinator/main.cjs pure schema declaration slice evaluated against proto.cjs's runtime
 */
function loadOriginalClient117ReferenceTypes(): Client117ReferenceTypes {
  if (cachedClient117) return cachedClient117;

  const protoMain = requireCjs(path.join(ASAR_117_DIST, "electron-main/proto.cjs")) as {
    toPlainMessage: (msg: unknown) => unknown;
  };
  const protoCold = requireCjs(path.join(ASAR_117_DIST, "electron-main/proto-cold.cjs")) as {
    GrokBotService: {
      methods: {
        sendGrokBotUserMessage: { O: MessageType<AnyMessage> };
        ensureSandBox: { O: MessageType<AnyMessage> };
      };
    };
  };

  const runtimeSym = Symbol.for("sand.main-app.proto.runtime");
  const clientRuntime = (globalThis as Record<symbol, unknown>)[runtimeSym] as {
    protobuf: { proto3: unknown; protoInt64: unknown; Timestamp: unknown };
    compact: {
      CompactMessage: unknown;
      CompactEmptyMessage: unknown;
      enumType: unknown;
      initPartial: unknown;
    };
  };
  assert.ok(clientRuntime?.protobuf && clientRuntime?.compact, "Expected proto.cjs runtime on globalThis");

  const coordSrc = fs.readFileSync(path.join(ASAR_117_DIST, "node-agent-coordinator/main.cjs"), "utf8");
  const startIdx = coordSrc.indexOf('var FT="aiserver.v1."');
  const endMarker = "};var H;(function(e){e[e.Canceled=1]";
  const endIdx = coordSrc.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Expected coordinator protobuf schema block");

  const coordSlice = coordSrc.slice(startIdx, endIdx + 2);
  const evalCoordSchemas = new Function(
    "dn",
    "Zn",
    "Je",
    "be",
    "Ae",
    "J",
    "an",
    `${coordSlice}\nreturn ld;`,
  ) as (
    dn: unknown,
    Zn: unknown,
    Je: unknown,
    be: unknown,
    Ae: unknown,
    J: unknown,
    an: unknown,
  ) => {
    methods: {
      watchGrokBotTranscripts: { O: MessageType<AnyMessage> };
      listGrokBotTranscriptEntries: { O: MessageType<AnyMessage> };
    };
  };
  const coordSvc = evalCoordSchemas(
    clientRuntime.compact.CompactMessage,
    clientRuntime.compact.CompactEmptyMessage,
    clientRuntime.compact.enumType,
    clientRuntime.protobuf.proto3,
    clientRuntime.protobuf.protoInt64,
    clientRuntime.compact.initPartial,
    clientRuntime.protobuf.Timestamp,
  );

  cachedClient117 = {
    toPlainMessage: protoMain.toPlainMessage,
    SendGrokBotUserMessageResponse: protoCold.GrokBotService.methods.sendGrokBotUserMessage.O,
    EnsureSandBoxResponse: protoCold.GrokBotService.methods.ensureSandBox.O,
    GrokBotTranscriptWatchFrame: coordSvc.methods.watchGrokBotTranscripts.O,
    ListGrokBotTranscriptEntriesResponse: coordSvc.methods.listGrokBotTranscriptEntries.O,
  };
  return cachedClient117;
}

function normalizePlainForCrossRuntimeCompare(val: unknown): unknown {
  if (val === undefined || val === null || typeof val !== "object") return val;
  if (val instanceof Uint8Array) return Buffer.from(val);
  if (Array.isArray(val)) return val.map(normalizePlainForCrossRuntimeCompare);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = normalizePlainForCrossRuntimeCompare(v);
    }
  }
  return out;
}

function verifyBidirectionalBinaryParity(
  label: string,
  ourType: MessageType<AnyMessage>,
  clientType: MessageType<AnyMessage>,
  clientToPlain: (msg: unknown) => unknown,
  payload: Record<string, unknown>,
): ParityRecord {
  assert.equal(ourType.typeName, clientType.typeName, `typeName mismatch on ${label}`);

  // 1. Encode with OpenGrokBotService self-contained descriptors -> decode with unmodified 1.17.0 client class
  const ourMsg = new ourType(payload);
  const ourBytes = ourMsg.toBinary();
  assert.ok(ourBytes.byteLength > 0, `Expected non-empty binary payload for ${label}`);

  const clientDecoded = clientType.fromBinary(ourBytes);
  const ourPlain = normalizePlainForCrossRuntimeCompare(toPlainMessage(ourMsg));
  const clientPlain = normalizePlainForCrossRuntimeCompare(clientToPlain(clientDecoded));
  assert.deepEqual(clientPlain, ourPlain, `Client 1.17.0 decoded plain mismatch for ${label}`);
  assert.deepEqual(clientDecoded.toJson(), ourMsg.toJson(), `Client 1.17.0 JSON projection mismatch for ${label}`);

  // 2. Re-encode from 1.17.0 client class -> decode back with OpenGrokBotService descriptors & compare raw bytes
  const clientReencoded = clientDecoded.toBinary();
  assert.equal(
    Buffer.compare(Buffer.from(ourBytes), Buffer.from(clientReencoded)),
    0,
    `Wire byte mismatch between OpenGrokBotService and asar-1.17 on ${label}`,
  );

  const ourRedecoded = ourType.fromBinary(clientReencoded);
  assert.deepEqual(
    normalizePlainForCrossRuntimeCompare(toPlainMessage(ourRedecoded)),
    ourPlain,
    `Reverse decode mismatch for ${label}`,
  );

  const hex = Buffer.from(ourBytes).toString("hex");
  return {
    label,
    typeName: ourType.typeName,
    byteLength: ourBytes.byteLength,
    hexPrefix: hex.length > 36 ? `${hex.slice(0, 36)}…` : hex,
    exactMatch: true,
  };
}

test("M1-T2.1: Self-contained 1.17.0 descriptor registry covers all M1-M5 services, RPCs, fields, and oneofs", () => {
  const descriptorsSrc = fs.readFileSync(path.resolve("src/ogbs/proto/aiserver-v1-descriptors.ts"), "utf8");
  assert.ok(!descriptorsSrc.includes("grok117-bridge"), "Descriptors file must have zero private path dependencies");
  assert.ok(!descriptorsSrc.includes("asar-1.17"), "Descriptors file must have zero asar-1.17 runtime imports");

  const stats = Desc.SCHEMA_EXTRACTION_STATS;
  assert.ok(stats.enumCount >= 560, `Expected >= 560 enums, got ${stats.enumCount}`);
  assert.ok(stats.messageCount >= 3150, `Expected >= 3150 messages, got ${stats.messageCount}`);
  assert.ok(stats.serviceCount >= 10, `Expected >= 10 services, got ${stats.serviceCount}`);
  assert.ok(stats.rpcMethodCount >= 600, `Expected >= 600 RPC methods, got ${stats.rpcMethodCount}`);
  assert.ok(
    stats.serviceMethodCounts["aiserver.v1.GrokBotService"] >= 429,
    `Expected >= 429 GrokBotService RPCs, got ${stats.serviceMethodCounts["aiserver.v1.GrokBotService"]}`,
  );
  assert.equal(stats.serviceMethodCounts["aiserver.v1.DashboardService"], 119);

  // Verify GrokBotTranscriptWatchFrame 15 oneof branches tag 1..15
  const expectedWatchCases = [
    [1, "connected", "aiserver.v1.GrokBotTranscriptWatchConnected"],
    [2, "rows", "aiserver.v1.GrokBotTranscriptWatchRows"],
    [3, "cleared", "aiserver.v1.GrokBotTranscriptWatchCleared"],
    [4, "cursor_too_old", "aiserver.v1.GrokBotTranscriptWatchCursorTooOld"],
    [5, "heartbeat", "aiserver.v1.GrokBotTranscriptWatchHeartbeat"],
    [6, "agent_state", "aiserver.v1.GrokBotTranscriptWatchAgentState"],
    [7, "computer_actions", "aiserver.v1.GrokBotTranscriptWatchComputerActions"],
    [8, "agent_state_changed", "aiserver.v1.GrokBotTranscriptWatchAgentStateChanged"],
    [9, "turn_failed", "aiserver.v1.GrokBotTranscriptWatchTurnFailed"],
    [10, "roster_changed", "aiserver.v1.GrokBotTranscriptWatchRosterChanged"],
    [11, "box_state", "aiserver.v1.GrokBotTranscriptWatchBoxState"],
    [12, "page_title_changed", "aiserver.v1.GrokBotTranscriptWatchPageTitleChanged"],
    [13, "client_event", "aiserver.v1.GrokBotTranscriptWatchClientEvent"],
    [14, "reply_preview", "aiserver.v1.GrokBotTranscriptWatchReplyPreview"],
    [15, "remote_browser_egress", "aiserver.v1.GrokBotTranscriptWatchRemoteBrowserEgress"],
  ] as const;

  const watchFields = Desc.GrokBotTranscriptWatchFrame.fields.list();
  assert.equal(watchFields.length, 15);
  for (const [no, name, subTypeName] of expectedWatchCases) {
    const f = watchFields.find((item) => item.no === no);
    assert.ok(f, `Missing WatchFrame tag ${no}`);
    assert.equal(f.name, name);
    assert.equal(f.oneof?.name, "frame");
    assert.equal(f.kind, "message");
    assert.equal(f.T.typeName, subTypeName);
  }

  // Verify GrokBotTranscriptEntry tags 1..8 & optional blob_hash omission behavior
  const entryFields = Desc.GrokBotTranscriptEntry.fields.list();
  assert.equal(entryFields.length, 8);
  const byTag = new Map(entryFields.map((f) => [f.no, f]));
  const assertScalarField = (no: number, expectedName: string, expectedScalar: ScalarType, expectedOpt = false) => {
    const f = byTag.get(no);
    assert.ok(f && f.kind === "scalar", `Expected scalar field at tag ${no}`);
    assert.equal(f.name, expectedName);
    assert.equal(f.T, expectedScalar);
    assert.equal(f.opt, expectedOpt);
  };
  assertScalarField(1, "seq", ScalarType.UINT64, false);
  assertScalarField(2, "entry_kind", ScalarType.STRING, false);
  assertScalarField(3, "body", ScalarType.BYTES, true);
  assertScalarField(4, "blob_hash", ScalarType.STRING, true);
  assertScalarField(5, "updated_seq", ScalarType.UINT64, false);
  assertScalarField(6, "entry_id", ScalarType.STRING, true);
  assertScalarField(7, "body_omitted", ScalarType.BOOL, false);
  assert.equal(byTag.get(8)?.name, "task_numbers");
  assert.equal(byTag.get(8)?.repeated, true);

  const omittedEntry = new Desc.GrokBotTranscriptEntry({
    seq: 7n,
    entryKind: "message",
    updatedSeq: 12n,
    entryId: "entry_oversized_7",
    bodyOmitted: true,
  });
  const roundTrippedOmitted = Desc.GrokBotTranscriptEntry.fromBinary(omittedEntry.toBinary()) as unknown as {
    body?: Uint8Array;
    blobHash?: string;
    bodyOmitted: boolean;
  };
  assert.equal(roundTrippedOmitted.body, undefined);
  assert.equal(roundTrippedOmitted.blobHash, undefined);
  assert.equal(roundTrippedOmitted.bodyOmitted, true);

  // Verify all required M1-M5 RPC lookups across all 5 core services
  const mustExistRpcs: ReadonlyArray<readonly [string, string, MethodKind]> = [
    ["aiserver.v1.GrokBotService", "WatchGrokBotTranscripts", MethodKind.ServerStreaming],
    ["aiserver.v1.GrokBotService", "ListGrokBotTranscriptEntries", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetGrokBotRuntimeCapabilities", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ListGrokBotAgents", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "CreateGrokBotTemporalAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "CreateGrokBotAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "UpdateGrokBotAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "DeleteGrokBotAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "CreateGrokBotRoom", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotRoomMembers", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotAgentClientState", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetGrokBotTermsSeen", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "MarkGrokBotTermsSeen", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetGrokBotUserRuntimeSettings", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "UpdateGrokBotUserRuntimeSettings", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotMainAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "EnsureGrokBotDefaultMainAgent", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetGrokBotUserMcpSettings", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotUserMcpSettings", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SendGrokBotUserMessage", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetGrokBotSendStatus", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "InterruptGrokBotAgentRun", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "StartFreshGrokBotConversation", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "RollBackGrokBotConversation", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "EnsureSandBox", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "GetSandBoxRunState", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "WatchSandBoxMigration", MethodKind.ServerStreaming],
    ["aiserver.v1.GrokBotService", "IssueGrokBotUserComputerCredential", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "WatchGrokBotUserComputerRequests", MethodKind.ServerStreaming],
    ["aiserver.v1.GrokBotService", "PollGrokBotUserComputerRequests", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SubmitGrokBotUserComputerResponses", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "WithdrawGrokBotUserComputerPresence", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ReportGrokBotUserComputerStop", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ListGrokBotAgentAutomations", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ListGrokBotAgentRoutines", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotAgentRoutineEnabled", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "DeleteGrokBotAgentRoutine", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SetGrokBotAgentRoutineForTeam", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ListGrokBotUserBotMemories", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SearchGrokBotTranscripts", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "BeginGrokBotAttachmentUpload", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "RespondGrokBotWidget", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "SubmitGrokBotUserForm", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ResolveGrokBotAutoReviewApproval", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ResolveGrokBotLocalToolPermission", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ResolveGrokBotConnectorGrant", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "ReactToGrokBotMessage", MethodKind.Unary],
    ["aiserver.v1.GrokBotService", "VoteGrokBotFeedback", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "GetMe", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "GetTeams", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "GetUserPrivacyMode", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "GetSandAccessStatus", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "GetSandUsageStatus", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "RegisterSandMachine", MethodKind.Unary],
    ["aiserver.v1.DashboardService", "ListSandMachines", MethodKind.Unary],
    ["aiserver.v1.AnalyticsService", "BootstrapStatsig", MethodKind.Unary],
    ["aiserver.v1.AgentStoreService", "ReadAgentStoreFile", MethodKind.Unary],
    ["aiserver.v1.AgentStoreService", "ListAgentStoreDirectory", MethodKind.Unary],
    ["aiserver.v1.AgentStoreService", "PresignAgentStoreReads", MethodKind.Unary],
    ["aiserver.v1.AgentStoreService", "PresignAgentStoreWrites", MethodKind.Unary],
    ["aiserver.v1.AiService", "TranscribeAudio", MethodKind.Unary],
    ["aiserver.v1.AiService", "TextToSpeech", MethodKind.Unary],
    ["aiserver.v1.AiService", "ReportAgentFeedback", MethodKind.Unary],
  ];

  for (const [svc, method, expectedKind] of mustExistRpcs) {
    const found = Desc.lookupRpcMethod(svc, method);
    assert.ok(found, `Expected lookupRpcMethod(${svc}, ${method}) to resolve`);
    assert.equal(found.kind, expectedKind, `Unexpected kind for ${svc}/${method}`);
  }

  // Verify isPrunedReadOnlyRpc classification
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "ListGrokBotConnections"), true);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "ListGrokBotThirdPartyConnections"), true);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "GetGrokBotAgentPlugins"), true);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "ListGrokBotMcpTools"), true);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "ListGrokBotUnlistedFuturePanel"), true);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "SendGrokBotUserMessage"), false);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "WatchGrokBotTranscripts"), false);
  assert.equal(Desc.isPrunedReadOnlyRpc("aiserver.v1.DashboardService", "GetMe"), false);
  assert.equal(
    Desc.isPrunedReadOnlyRpc("aiserver.v1.GrokBotService", "ListGrokBotAgents", new Set(["ListGrokBotAgents"])),
    false,
  );
});

test("M1-T2.2: Bidirectional byte-for-byte binary parity with asar-1.17 across all 15 WatchFrames and core RPC responses", () => {
  const client117 = loadOriginalClient117ReferenceTypes();
  const sampleEntryJson = new TextEncoder().encode(
    JSON.stringify({
      id: "entry_01JTEST",
      kind: "message",
      role: "user",
      content: "Hello OpenGrokBotService!",
      clientNonce: "msg_nonce_01",
      timestampMs: 1767139200000,
    }),
  );

  const fifteenWatchFrames: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    [
      "Tag 1 · connected",
      {
        frame: {
          case: "connected",
          value: { streamId: "stream_01", serverTimeMs: 1767139200123n, absoluteLifetimeMs: 3600000n },
        },
      },
    ],
    [
      "Tag 2 · rows",
      {
        frame: {
          case: "rows",
          value: {
            agentId: "agent_main",
            generation: 2,
            sessionId: "default",
            replay: false,
            entries: [
              {
                seq: 1n,
                entryKind: "message",
                body: sampleEntryJson,
                updatedSeq: 10n,
                entryId: "entry_01JTEST",
                bodyOmitted: false,
                taskNumbers: [1, 2],
              },
              {
                seq: 2n,
                entryKind: "send-message",
                updatedSeq: 11n,
                entryId: "entry_02LARGE",
                bodyOmitted: true,
              },
            ],
            deletes: [{ seq: 0n, updatedSeq: 12n, entryId: "entry_00OLD" }],
          },
        },
      },
    ],
    [
      "Tag 3 · cleared",
      {
        frame: {
          case: "cleared",
          value: { agentId: "agent_main", newGeneration: 3, sessionId: "default" },
        },
      },
    ],
    [
      "Tag 4 · cursor_too_old",
      {
        frame: {
          case: "cursorTooOld",
          value: { agentId: "agent_main", generation: 1, sessionId: "" },
        },
      },
    ],
    [
      "Tag 5 · heartbeat",
      {
        frame: {
          case: "heartbeat",
          value: { serverTimeMs: 1767139215000n },
        },
      },
    ],
    [
      "Tag 6 · agent_state",
      {
        frame: {
          case: "agentState",
          value: {
            snapshot: true,
            live: [
              {
                agentId: "agent_main",
                isRunning: true,
                isComposingMessage: true,
                updatedAtMs: 1767139205000n,
                staleAfterMs: 120000n,
                sessionId: "",
                hasRunningSubagents: false,
                workingTaskIds: ["task_1"],
                lastTurnSettlement: {
                  turnId: "turn_prev_01",
                  outcome: "completed",
                  settledAtMs: 1767139199000n,
                  clientNonce: "nonce_prev_01",
                },
              },
            ],
            client: [
              {
                agentId: "agent_main",
                hiddenFromSidebar: false,
              },
            ],
          },
        },
      },
    ],
    [
      "Tag 7 · computer_actions",
      {
        frame: {
          case: "computerActions",
          value: {
            actions: [
              {
                agentId: "agent_main",
                type: "click",
                x: 640.5,
                y: 420.25,
                button: "left",
                count: 1,
                atMs: 1767139206000n,
              },
            ],
          },
        },
      },
    ],
    [
      "Tag 8 · agent_state_changed",
      {
        frame: {
          case: "agentStateChanged",
          value: {
            agentId: "agent_main",
            families: ["automations", "skills", "memoryFacts", "libraryFiles", "subagents"],
            changedAtMs: 1767139207000n,
          },
        },
      },
    ],
    [
      "Tag 9 · turn_failed",
      {
        frame: {
          case: "turnFailed",
          value: {
            agentId: "agent_main",
            sessionId: "",
            turnId: "turn_err_09",
            code: Number(Desc.GrokBotTurnFailureCode.RATE_LIMIT),
            summary: "Upstream model rate limit exceeded",
            failedAtMs: 1767139208000n,
            account: Number(Desc.GrokBotTurnFailureAccount.OWNER),
            clientNonces: ["nonce_err_09"],
          },
        },
      },
    ],
    [
      "Tag 10 · roster_changed",
      {
        frame: {
          case: "rosterChanged",
          value: {
            kind: Number(Desc.GrokBotRosterChangeKind.AGENT_UPDATED),
            agentId: "agent_main",
            changedAtMs: 1767139209000n,
            changedFields: [Number(Desc.GrokBotUserSettingsField.PINNED_AGENTS)],
          },
        },
      },
    ],
    [
      "Tag 11 · box_state",
      {
        frame: {
          case: "boxState",
          value: {
            snapshot: true,
            state: {
              runState: Number(Desc.SandBoxRunState.RUNNING),
              recreateInFlight: false,
              imageUpdateAvailable: false,
              hostVersion: "0.1.0-ogbs",
              diskPressure: Number(Desc.GrokBotBoxDiskPressureLevel.NONE),
              updatedAtMs: 1767139210000n,
              imageTag: "universal:sand-box-latest",
            },
          },
        },
      },
    ],
    [
      "Tag 12 · page_title_changed",
      {
        frame: {
          case: "pageTitleChanged",
          value: {
            storeId: "store_agent_main",
            page: { case: "canvasId", value: "canvas_01" },
            title: "Milestone 1 Architecture Notes",
            changedAtMs: 1767139211000n,
            contentChanged: true,
            dataChangedIds: ["block_1"],
            dataChangedRunId: "run_12",
          },
        },
      },
    ],
    [
      "Tag 13 · client_event",
      {
        frame: {
          case: "clientEvent",
          value: {
            event: {
              eventId: "evt_13",
              createdAt: Timestamp.fromDate(new Date(1767139212000)),
              expiresAt: Timestamp.fromDate(new Date(1767142812000)),
            },
          },
        },
      },
    ],
    [
      "Tag 14 · reply_preview",
      {
        frame: {
          case: "replyPreview",
          value: {
            agentId: "agent_main",
            sessionId: "",
            entryId: "entry_preview_14",
            seq: 14,
            text: "Synthesizing binary verification report...",
            withdrawn: false,
            timestampMs: 1767139213000n,
            expiresAtMs: 1767139243000n,
          },
        },
      },
    ],
    [
      "Tag 15 · remote_browser_egress",
      {
        frame: {
          case: "remoteBrowserEgress",
          value: {
            snapshot: true,
            wants: [
              {
                browserId: "browser_15",
                ownerHash: "sha256_owner",
                seq: 15n,
                computer: "machine_local",
              },
            ],
          },
        },
      },
    ],
  ];

  watchFrameParityRecords.length = 0;
  for (const [label, frameObj] of fifteenWatchFrames) {
    const rec = verifyBidirectionalBinaryParity(
      label,
      Desc.GrokBotTranscriptWatchFrame,
      client117.GrokBotTranscriptWatchFrame,
      client117.toPlainMessage,
      frameObj,
    );
    watchFrameParityRecords.push(rec);
  }
  assert.equal(watchFrameParityRecords.length, 15);

  // Core Unary Responses cross-implementation binary verification against electron-main/proto-cold.cjs & coordinator
  rpcMessageParityRecords.length = 0;

  rpcMessageParityRecords.push(
    verifyBidirectionalBinaryParity(
      "SendGrokBotUserMessageResponse",
      Desc.SendGrokBotUserMessageResponse,
      client117.SendGrokBotUserMessageResponse,
      client117.toPlainMessage,
      {
        dispatched: true,
        mode: Number(Desc.GrokBotTemporalHarnessMode.LIVE),
        workflowId: "wf_temporal_agent_main",
        delivery: Number(Desc.GrokBotUserMessageDelivery.ACCEPTED_TEMPORAL),
        taskId: "task_turn_01",
      },
    ),
  );

  rpcMessageParityRecords.push(
    verifyBidirectionalBinaryParity(
      "EnsureSandBoxResponse",
      Desc.EnsureSandBoxResponse,
      client117.EnsureSandBoxResponse,
      client117.toPlainMessage,
      {
        cluster: "ogbs-local",
        tenantId: "tenant_1",
        podId: "sand-worker-default",
        networkToken: "hmac.v1.worker-default.1767142800",
        execDaemonAuthToken: "local",
        execDaemonUrl: "http://127.0.0.1:1337",
        vncUrl:
          "http://127.0.0.1:28443/box-vnc/worker-default/vnc.html?path=box-vnc/worker-default/websockify&network_token=hmac.v1",
        terminalsFolder: "/workspace/.terminals",
        imageUpdateAvailable: false,
        gatewayUrl: "http://127.0.0.1:28443/box-gateway/worker-default",
        gatewayToken: "gw_token_redacted",
        forkVncBaseUrl: "http://127.0.0.1:28443/box-fork-vnc/worker-default",
        runState: Number(Desc.SandBoxRunState.RUNNING),
        credentialsRefreshAfterSeconds: 900,
        vncDisabled: false,
        vncDisabledByTeam: false,
      },
    ),
  );

  rpcMessageParityRecords.push(
    verifyBidirectionalBinaryParity(
      "ListGrokBotTranscriptEntriesResponse",
      Desc.ListGrokBotTranscriptEntriesResponse,
      client117.ListGrokBotTranscriptEntriesResponse,
      client117.toPlainMessage,
      {
        generation: 2,
        updatedSeqLocked: true,
        nextBeforeSeq: 1n,
        entries: [
          {
            seq: 2n,
            entryKind: "message",
            body: sampleEntryJson,
            updatedSeq: 20n,
            entryId: "entry_01JTEST",
            bodyOmitted: false,
            taskNumbers: [1],
          },
        ],
        deletes: [{ seq: 3n, updatedSeq: 21n, entryId: "entry_rolled_back" }],
      },
    ),
  );
});

test("M1-T2.3: 5-byte Connect envelope decoder handles 1-byte chunk splits, gzip flags, and bomb limits", async () => {
  const f1 = await packConnectEnvelope(new TextEncoder().encode('{"hello":"world"}'), { compressGzip: false });
  const f2 = await packConnectEnvelope(new TextEncoder().encode("compressed-payload-".repeat(40)), {
    compressGzip: true,
  });
  const f3 = await packConnectEnvelope(new TextEncoder().encode("{}"), { endStream: true });

  assert.equal(f1[0], 0x00);
  assert.equal(f2[0], CONNECT_FLAG_COMPRESSED);
  assert.equal(f3[0], CONNECT_FLAG_END_STREAM);

  const merged = new Uint8Array(f1.byteLength + f2.byteLength + f3.byteLength);
  merged.set(f1, 0);
  merged.set(f2, f1.byteLength);
  merged.set(f3, f1.byteLength + f2.byteLength);

  // Feed 1 byte at a time
  const decoder = new ConnectEnvelopeDecoder(4096);
  const collected = [];
  for (let i = 0; i < merged.byteLength; i++) {
    for (const raw of decoder.push(merged.subarray(i, i + 1))) {
      collected.push(await unpackConnectEnvelope(raw, 4096));
    }
  }
  decoder.assertComplete();
  assert.equal(collected.length, 3);
  assert.equal(new TextDecoder().decode(collected[0]!.data), '{"hello":"world"}');
  assert.equal(collected[1]!.compressed, true);
  assert.equal(new TextDecoder().decode(collected[1]!.data), "compressed-payload-".repeat(40));
  assert.equal(collected[2]!.endStream, true);
  assert.deepEqual(collected[2]!.end, {});

  // Incomplete envelope must fail with invalid_argument
  const truncated = new ConnectEnvelopeDecoder(4096);
  truncated.push(f1.subarray(0, 4));
  assert.throws(
    () => truncated.assertComplete(),
    (err: unknown) => err instanceof ConnectRpcError && err.code === ConnectCode.InvalidArgument,
  );

  // Gzip bomb exceeding maxBytes must fail inside gunzip with resource_exhausted
  const bomb = zlib.gzipSync(Buffer.alloc(32 * 1024, 0x41));
  const bombFrame = new Uint8Array(5 + bomb.byteLength);
  bombFrame[0] = CONNECT_FLAG_COMPRESSED;
  new DataView(bombFrame.buffer).setUint32(1, bomb.byteLength, false);
  bombFrame.set(bomb, 5);

  await assert.rejects(
    () => decodeConnectEnvelopes(bombFrame, 2048),
    (err: unknown) => err instanceof ConnectRpcError && err.code === ConnectCode.ResourceExhausted,
  );
});

test("M1-T2.4: Live ephemeral :0 HTTP ConnectRPC server supports Unary, Gzip, Server-Streaming, Mid-Stream Error, AbortSignal, and Pruned {} fallback", async () => {
  const client117 = loadOriginalClient117ReferenceTypes();
  const codec = new ConnectCodec({
    readMaxBytes: 64 * 1024,
    writeMaxBytes: 64 * 1024,
    compressMinBytes: 128,
  });

  let migrationServerAbortedResolve!: () => void;
  const migrationServerAbortedPromise = new Promise<void>((resolve) => {
    migrationServerAbortedResolve = resolve;
  });
  let writeAfterAbortResult: boolean | undefined;

  const server = http.createServer((req, res) => {
    void codec.handleNodeRequest(req, res, {
      unary: {
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage": (reqMsg) => {
          const typed = reqMsg as unknown as { agentId: string; messageId: string; text: string };
          if (typed.text === "TRIGGER_INVALID") {
            throw ConnectRpcError.invalidArgument("simulated invalid prompt text");
          }
          return {
            dispatched: true,
            mode: Number(Desc.GrokBotTemporalHarnessMode.LIVE),
            workflowId: `wf_${typed.agentId}`,
            delivery:
              typed.messageId === "dup_1"
                ? Number(Desc.GrokBotUserMessageDelivery.DUPLICATE)
                : Number(Desc.GrokBotUserMessageDelivery.ACCEPTED_TEMPORAL),
            taskId: `task_${typed.messageId}`,
          };
        },
        "aiserver.v1.AnalyticsService/BootstrapStatsig": () => ({
          config: JSON.stringify({
            feature_gates: {
              sand_transcript_server_tail: { name: "sand_transcript_server_tail", value: true, rule_id: "default" },
            },
          }),
        }),
      },
      serverStream: {
        "aiserver.v1.GrokBotService/WatchGrokBotTranscripts": async (reqMsg, writer) => {
          const typed = reqMsg as unknown as { cursors: Array<{ agentId: string; sessionId: string }> };
          const firstCursor = typed.cursors[0];
          const shouldFailMidStream = firstCursor?.agentId === "agent_fail_midstream";

          await writer.write({
            frame: {
              case: "connected",
              value: { streamId: "live_stream_01", serverTimeMs: 1767139200000n, absoluteLifetimeMs: 3600000n },
            },
          });

          const repeatedBody = new TextEncoder().encode(
            JSON.stringify({
              id: "entry_stream_01",
              kind: "message",
              role: "assistant",
              content: "Streaming response token chunk ".repeat(12),
              timestampMs: 1767139201000,
            }),
          );
          await writer.write(
            {
              frame: {
                case: "rows",
                value: {
                  agentId: firstCursor?.agentId ?? "agent_main",
                  generation: 1,
                  sessionId: firstCursor?.sessionId ?? "default",
                  entries: [
                    {
                      seq: 1n,
                      entryKind: "message",
                      body: repeatedBody,
                      updatedSeq: 1n,
                      entryId: "entry_stream_01",
                      bodyOmitted: false,
                    },
                  ],
                },
              },
            },
            { compress: true },
          );

          if (shouldFailMidStream) {
            throw ConnectRpcError.unavailable("simulated upstream WatchHub failover");
          }

          await writer.write({
            frame: {
              case: "heartbeat",
              value: { serverTimeMs: 1767139215000n },
            },
          });
          await writer.close({ "x-ogbs-stream": "clean-eof" });
        },
        "aiserver.v1.GrokBotService/WatchSandBoxMigration": async (_reqMsg, writer) => {
          await new Promise<void>((resolve) => {
            if (writer.signal.aborted) {
              resolve();
              return;
            }
            writer.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          writeAfterAbortResult = await writer.write({});
          migrationServerAbortedResolve();
        },
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  assert.ok(port > 0, "Expected random ephemeral port from :0 bind");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unary application/proto + gzip request & response compression
    const protoReqBytes = new Desc.SendGrokBotUserMessageRequest({
      agentId: "agent_alpha",
      messageId: "msg_001",
      text: "Hello over compressed application/proto! ".repeat(10),
    }).toBinary();
    const gzippedReq = zlib.gzipSync(protoReqBytes);

    const unaryProtoRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/SendGrokBotUserMessage`, {
      method: "POST",
      headers: {
        "Content-Type": "application/proto",
        "Content-Encoding": "gzip",
        "Accept-Encoding": "gzip",
      },
      body: gzippedReq,
    });
    assert.equal(unaryProtoRes.status, 200);
    assert.equal(unaryProtoRes.headers.get("content-type"), "application/proto");
    const unaryRespBytes = new Uint8Array(await unaryProtoRes.arrayBuffer());
    const decodedByClient117 = client117.SendGrokBotUserMessageResponse.fromBinary(unaryRespBytes) as unknown as {
      dispatched: boolean;
      mode: number;
      delivery: number;
      workflowId: string;
    };
    assert.equal(decodedByClient117.dispatched, true);
    assert.equal(decodedByClient117.mode, Number(Desc.GrokBotTemporalHarnessMode.LIVE));
    assert.equal(decodedByClient117.delivery, Number(Desc.GrokBotUserMessageDelivery.ACCEPTED_TEMPORAL));
    assert.equal(decodedByClient117.workflowId, "wf_agent_alpha");
    httpVerificationSummary.push("Unary application/proto + gzip -> 200 OK (asar-1.17 decoded)");

    // 2. Unary application/json (SendGrokBotUserMessage duplicate & BootstrapStatsig)
    const unaryJsonRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/SendGrokBotUserMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "agent_alpha", messageId: "dup_1", text: "idempotent retry" }),
    });
    assert.equal(unaryJsonRes.status, 200);
    const unaryJsonBody = (await unaryJsonRes.json()) as { dispatched: boolean; delivery: string };
    assert.equal(unaryJsonBody.dispatched, true);
    assert.equal(unaryJsonBody.delivery, "GROK_BOT_USER_MESSAGE_DELIVERY_DUPLICATE");

    const statsigRes = await fetch(`${baseUrl}/aiserver.v1.AnalyticsService/BootstrapStatsig`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operatingSystem: "linux", customerViewMode: "STATSIG_CUSTOMER_VIEW_MODE_PERSONAL" }),
    });
    assert.equal(statsigRes.status, 200);
    const statsigBody = (await statsigRes.json()) as { config: string };
    assert.ok(statsigBody.config.includes("sand_transcript_server_tail"));
    httpVerificationSummary.push("Unary application/json + BootstrapStatsig -> 200 OK");

    // 3. Unary ConnectRpcError -> HTTP 400 + Connect JSON error payload
    const unaryErrRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/SendGrokBotUserMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/proto" },
      body: Buffer.from(
        new Desc.SendGrokBotUserMessageRequest({
          agentId: "agent_alpha",
          messageId: "msg_bad",
          text: "TRIGGER_INVALID",
        }).toBinary(),
      ),
    });
    assert.equal(unaryErrRes.status, 400);
    const errBody = (await unaryErrRes.json()) as { code: string; message: string };
    assert.equal(errBody.code, "invalid_argument");
    assert.match(errBody.message, /simulated invalid prompt text/);
    httpVerificationSummary.push("Unary ConnectRpcError -> HTTP 400 invalid_argument JSON");

    // 4. Server-Streaming multi-frame + per-frame gzip (0x01) + EndStream (0x02)
    const watchReqBytes = new Desc.WatchGrokBotTranscriptsRequest({
      cursors: [{ agentId: "agent_alpha", generation: 1, afterUpdatedSeq: 0n, sessionId: "default" }],
      inlineBodyMaxBytes: 65536,
    }).toBinary();
    const watchReqEnvelope = await packConnectEnvelope(watchReqBytes, { compressGzip: true });

    const streamRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/connect+proto",
        "Connect-Content-Encoding": "gzip",
        "Connect-Accept-Encoding": "gzip",
      },
      body: Buffer.from(watchReqEnvelope),
    });
    assert.equal(streamRes.status, 200);
    assert.equal(streamRes.headers.get("content-type"), "application/connect+proto");
    assert.equal(streamRes.headers.get("connect-content-encoding"), "gzip");

    const rawStreamBuf = new Uint8Array(await streamRes.arrayBuffer());
    const streamEnvelopes = await decodeConnectEnvelopes(rawStreamBuf);
    assert.equal(streamEnvelopes.length, 4);
    assert.equal(streamEnvelopes[0]!.endStream, false);
    assert.equal(streamEnvelopes[1]!.compressed, true);
    assert.equal(streamEnvelopes[2]!.endStream, false);
    assert.equal(streamEnvelopes[3]!.endStream, true);
    assert.equal(streamEnvelopes[3]!.end?.error, undefined);
    assert.deepEqual(streamEnvelopes[3]!.end?.metadata?.["x-ogbs-stream"], ["clean-eof"]);

    const f0 = client117.GrokBotTranscriptWatchFrame.fromBinary(streamEnvelopes[0]!.data) as unknown as {
      frame: { case: string };
    };
    const f1 = client117.GrokBotTranscriptWatchFrame.fromBinary(streamEnvelopes[1]!.data) as unknown as {
      frame: { case: string; value: { agentId: string; entries: Array<{ entryId: string }> } };
    };
    const f2 = client117.GrokBotTranscriptWatchFrame.fromBinary(streamEnvelopes[2]!.data) as unknown as {
      frame: { case: string };
    };
    assert.equal(f0.frame.case, "connected");
    assert.equal(f1.frame.case, "rows");
    assert.equal(f1.frame.value.agentId, "agent_alpha");
    assert.equal(f1.frame.value.entries[0]?.entryId, "entry_stream_01");
    assert.equal(f2.frame.case, "heartbeat");
    httpVerificationSummary.push("Server-Stream 5B envelopes (0x00, 0x01 gzip, 0x02 EOF) -> OK");

    // 5. Server-Streaming mid-stream exception -> HTTP 200 + frames + flags=0x02 EndStream error JSON
    const failReqEnv = await packConnectEnvelope(
      new Desc.WatchGrokBotTranscriptsRequest({
        cursors: [{ agentId: "agent_fail_midstream", generation: 1, afterUpdatedSeq: 0n, sessionId: "" }],
      }).toBinary(),
    );
    const failStreamRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
      method: "POST",
      headers: { "Content-Type": "application/connect+proto" },
      body: Buffer.from(failReqEnv),
    });
    assert.equal(failStreamRes.status, 200);
    const failFrames = await decodeConnectEnvelopes(new Uint8Array(await failStreamRes.arrayBuffer()));
    assert.equal(failFrames.length, 3);
    assert.equal(failFrames[2]!.endStream, true);
    assert.equal(failFrames[2]!.end?.error?.code, "unavailable");
    assert.match(failFrames[2]!.end?.error?.message ?? "", /simulated upstream WatchHub failover/);
    httpVerificationSummary.push("Server-Stream mid-stream error -> flags=0x02 unavailable JSON");

    // 6. Client AbortController.abort() disconnect immediately triggers writer.signal on open stream
    const abortCtrl = new AbortController();
    const migEnv = await packConnectEnvelope(new Desc.WatchSandBoxMigrationRequest({}).toBinary());
    const migRes = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchSandBoxMigration`, {
      method: "POST",
      headers: { "Content-Type": "application/connect+proto" },
      body: Buffer.from(migEnv),
      signal: abortCtrl.signal,
    });
    // flushHeaders() ensures fetch resolves immediately with HTTP 200 while stream stays open!
    assert.equal(migRes.status, 200);
    abortCtrl.abort();
    await migrationServerAbortedPromise;
    assert.equal(writeAfterAbortResult, false, "writer.write() after client abort must return false without throwing");
    httpVerificationSummary.push("WatchSandBoxMigration flushHeaders() + AbortController disconnect -> OK");

    // 7. Pruned read-only GetGrokBot* / ListGrokBot* empty {} fallback (JSON & binary) vs mutating 501
    for (const prunedMethod of [
      "ListGrokBotConnections",
      "ListGrokBotThirdPartyConnections",
      "GetGrokBotAgentPlugins",
      "ListGrokBotMcpTools",
      "ListGrokBotFuturePrunedTab",
    ]) {
      const jsonFallback = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/${prunedMethod}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(jsonFallback.status, 200, `Expected 200 fallback for ${prunedMethod}`);
      assert.deepEqual(await jsonFallback.json(), {});

      const protoFallback = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/${prunedMethod}`, {
        method: "POST",
        headers: { "Content-Type": "application/proto" },
        body: new Uint8Array(0),
      });
      assert.equal(protoFallback.status, 200);
      assert.equal((await protoFallback.arrayBuffer()).byteLength, 0);
    }

    const unimplMutating = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/DeleteGrokBotAgent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "agent_alpha" }),
    });
    assert.equal(unimplMutating.status, 501);
    const unimplJson = (await unimplMutating.json()) as { code: string };
    assert.equal(unimplJson.code, "unimplemented");
    httpVerificationSummary.push("Pruned GetGrokBot*/ListGrokBot* -> 200 {} fallback; mutating -> 501");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("M1-T2.5: Render visual verification report screenshot to artifacts/screenshots/v0.1.0/m1-t2-proto-connect.png", async () => {
  const freeDisp = findFreeDisplay(99, 189);
  assert.ok(freeDisp >= 99);

  const stats = Desc.SCHEMA_EXTRACTION_STATS;
  const watchRowsHtml = watchFrameParityRecords
    .map(
      (r) => `<tr>
        <td style="padding:5px 8px;color:#38bdf8;font-weight:600">${r.label}</td>
        <td style="padding:5px 8px;color:#cbd5e1;font-family:monospace;font-size:11px">${r.typeName.replace("aiserver.v1.", "")}</td>
        <td style="padding:5px 8px;text-align:right;font-family:monospace;color:#f8fafc">${r.byteLength} B</td>
        <td style="padding:5px 8px;font-family:monospace;font-size:11px;color:#94a3b8">${r.hexPrefix}</td>
        <td style="padding:5px 8px;text-align:center"><span style="background:#064e3b;color:#6ee7b7;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700">0-DIFF OK</span></td>
      </tr>`,
    )
    .join("");

  const rpcRowsHtml = rpcMessageParityRecords
    .map(
      (r) => `<div style="display:flex;justify-content:space-between;align-items:center;padding:7px 10px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;margin-bottom:6px">
        <div>
          <div style="font-family:monospace;font-size:12px;color:#e2e8f0;font-weight:600">${r.label}</div>
          <div style="font-family:monospace;font-size:10px;color:#64748b">${r.hexPrefix}</div>
        </div>
        <div style="text-align:right">
          <div style="font-family:monospace;font-size:12px;color:#38bdf8">${r.byteLength} B</div>
          <div style="font-size:10px;color:#34d399;font-weight:700">proto-cold.cjs ✔</div>
        </div>
      </div>`,
    )
    .join("");

  const httpListHtml = httpVerificationSummary
    .map(
      (line) =>
        `<div style="padding:6px 10px;background:#064e3b44;border-left:3px solid #10b981;color:#d1fae5;font-family:monospace;font-size:11.5px;margin-bottom:5px;border-radius:0 6px 6px 0">✔ ${line}</div>`,
    )
    .join("");

  const tmpHtml = path.join(os.tmpdir(), `m1-t2-proto-connect-${process.pid}.html`);
  const outPng = path.resolve("artifacts/screenshots/v0.1.0/m1-t2-proto-connect.png");

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>M1-T2 Verification Report</title></head>
<body style="margin:0;background:#020617;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:24px 28px;box-sizing:border-box">
  <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1e293b;padding-bottom:14px;margin-bottom:16px">
    <div>
      <div style="color:#38bdf8;font-size:12px;font-weight:800;letter-spacing:0.1em">OPENGROKBOTSERVICE · MILESTONE 1 WAVE 1 · M1-T2</div>
      <h1 style="margin:4px 0 0;font-size:24px;color:#f8fafc">ConnectRPC 5-Byte Framing Codec &amp; 1.17.0 Full Protobuf Registry</h1>
    </div>
    <div style="background:#065f46;border:1px solid #10b981;color:#ecfdf5;padding:8px 16px;border-radius:10px;font-weight:700;font-size:13px">
      ALL SUITES PASSED · 100% BYTE PARITY
    </div>
  </div>

  <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:16px">
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">EXTRACTED MESSAGES</div>
      <div style="font-size:24px;font-weight:800;color:#38bdf8;margin-top:2px">${stats.messageCount.toLocaleString("en-US")}</div>
      <div style="color:#64748b;font-size:11px">Self-contained proto3 TS</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">EXTRACTED ENUMS</div>
      <div style="font-size:24px;font-weight:800;color:#a78bfa;margin-top:2px">${stats.enumCount}</div>
      <div style="color:#64748b;font-size:11px">4 official 1.17.0 bundles</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">CONNECT SERVICES / RPCS</div>
      <div style="font-size:24px;font-weight:800;color:#34d399;margin-top:2px">${stats.serviceCount} / ${stats.rpcMethodCount}</div>
      <div style="color:#64748b;font-size:11px">GrokBotService: ${stats.serviceMethodCounts["aiserver.v1.GrokBotService"]} RPCs</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">WATCHFRAME ONEOF CASES</div>
      <div style="font-size:24px;font-weight:800;color:#fbbf24;margin-top:2px">15 / 15</div>
      <div style="color:#64748b;font-size:11px">Tags 1..15 binary verified</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">CONNECT ENVELOPE</div>
      <div style="font-size:24px;font-weight:800;color:#f472b6;margin-top:2px">1B + 4B BE</div>
      <div style="color:#64748b;font-size:11px">proto · json · gzip · 0x02 EOF</div>
    </div>
  </div>

  <div style="display:grid;grid-template-columns:1.45fr 1fr;gap:16px">
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px">
      <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
        WatchGrokBotTranscripts — 15 Frame Variants Cross-Implementation Binary Check (vs. asar-1.17)
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead>
          <tr style="border-bottom:1px solid #334155;color:#94a3b8;text-align:left;font-size:11px">
            <th style="padding:4px 8px">Tag / Oneof</th>
            <th style="padding:4px 8px">Protobuf Message</th>
            <th style="padding:4px 8px;text-align:right">Bytes</th>
            <th style="padding:4px 8px">Wire Hex Sample</th>
            <th style="padding:4px 8px;text-align:center">Parity</th>
          </tr>
        </thead>
        <tbody>${watchRowsHtml}</tbody>
      </table>
    </div>

    <div style="display:flex;flex-direction:column;gap:14px">
      <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px">
        <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
          Core Unary Response Binary Round-Trip (vs. proto-cold.cjs)
        </div>
        ${rpcRowsHtml}
      </div>

      <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px;flex:1">
        <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
          Ephemeral :0 HTTP ConnectRPC &amp; Framing Verification
        </div>
        ${httpListHtml}
      </div>
    </div>
  </div>
</body>
</html>`;

  fs.writeFileSync(tmpHtml, html, "utf8");
  try {
    await captureUrlOnIsolatedXvfb({
      targetUrl: `file://${tmpHtml}`,
      outPath: outPng,
      width: 1440,
      height: 900,
      settleMs: 1600,
    });
    const stat = fs.statSync(outPng);
    assert.ok(stat.size > 10_240, `Expected screenshot PNG > 10KB, got ${stat.size} bytes`);
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }
});
