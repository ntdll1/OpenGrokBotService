/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  memoryIdFor,
  registerMemoryController,
  type MemoryControllerHandle,
} from "../src/ogbs/edge/memory-controller.ts";
import type { AuthenticatedPrincipal } from "../src/ogbs/edge/pkce-auth-controller.ts";
import {
  bootOpenGrokBotService,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_DIR = path.join(REPO_ROOT, "artifacts/screenshots/v0.5.0");
const SCREENSHOT_PATH = path.join(SCREENSHOT_DIR, "m5-i2-grokbot-117-memory.png");
const MAIN_REPO_SCREENSHOT_DIR = path.join(MAIN_REPO_ROOT, "artifacts/screenshots/v0.5.0");
const MAIN_REPO_SCREENSHOT_PATH = path.join(
  MAIN_REPO_SCREENSHOT_DIR,
  "m5-i2-grokbot-117-memory.png",
);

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
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${desc}`);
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
      email: `tenant${userId}@local.internal`,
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
  if (bearerToken !== undefined) {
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

function mountMemoryControllerOnService(
  service: RunningOpenGrokBotService,
  overrides?: { synthesisDebounceMs?: number; synthesisRetryAttempts?: number },
): MemoryControllerHandle {
  const adapterAny = service.serviceAdapter as any;
  const dispatcher = (service.httpServer as any).dispatcher;

  const resolveAgentOwnerUserId = (agentId: string): number | undefined => {
    const raw = adapterAny.getBoundOwnerForAgent?.(agentId);
    if (raw !== undefined) {
      const parsed = Number.parseInt(String(raw), 10);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  };

  const listOwnedAgentIds = (userId: number): readonly string[] => {
    const out = new Set<string>();
    const map: Map<string, string> | undefined = adapterAny.agentOwners;
    if (map instanceof Map) {
      for (const [aid, ownerStr] of map.entries()) {
        if (String(ownerStr) === String(userId)) {
          out.add(aid);
        }
      }
    }
    return [...out];
  };

  const assertAgentOwnership = (agentId: string, principal: AuthenticatedPrincipal): void => {
    adapterAny.ensurePrincipalWorkerForAgent(agentId, principal);
  };

  return registerMemoryController(dispatcher, {
    config: service.config,
    auth: service.auth,
    host: service.host,
    watchHub: service.watchHub,
    assertAgentOwnership,
    listOwnedAgentIds,
    resolveAgentOwnerUserId,
    blobsDir: adapterAny.blobsDir,
    blobOwnership: adapterAny.blobOwnership,
    fileBridge: service.fileBridge,
    synthesisDebounceMs: overrides?.synthesisDebounceMs ?? 40,
    synthesisRetryAttempts: overrides?.synthesisRetryAttempts ?? 2,
  });
}

interface WatchCollector {
  readonly frames: any[];
  close(): Promise<void>;
}

async function openWatchStreamCollector(
  baseUrl: string,
  bearerToken: string,
  agentIds: readonly string[],
): Promise<WatchCollector> {
  const reqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest");
  const frameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame");
  assert.ok(reqType && frameType, "Expected WatchGrokBotTranscripts Protobuf descriptors");

  const reqBytes = new reqType({
    cursors: agentIds.map((agentId) => ({
      agentId,
      generation: 0,
      afterUpdatedSeq: 0n,
      sessionId: "",
    })),
    includeUnlistedAgents: false,
  } as any).toBinary();

  const header = Buffer.alloc(5);
  header[0] = 0;
  header.writeUInt32BE(reqBytes.byteLength, 1);
  const envelope = Buffer.concat([header, Buffer.from(reqBytes)]);

  const ac = new AbortController();
  const frames: any[] = [];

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
  assert.equal(res.status, 200, "Expected WatchGrokBotTranscripts HTTP 200");
  assert.ok(res.body, "Expected WatchGrokBotTranscripts readable stream");

  const decoder = new ConnectEnvelopeDecoder(16 * 1024 * 1024);
  const reader = res.body.getReader();

  const pump = (async () => {
    try {
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const decoded = decoder.push(value);
        for (const env of decoded) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) {
            continue;
          }
          const payload =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data, 16 * 1024 * 1024)
              : env.data;
          const msg = frameType.fromBinary(payload) as any;
          frames.push(msg);
        }
      }
    } catch {
      // Expected on AbortController cancel
    }
  })();

  await waitFor(
    () => frames.some((f) => f?.frame?.case === "connected"),
    5_000,
    25,
    "WatchGrokBotTranscripts connected handshake frame",
  );

  return {
    frames,
    async close() {
      ac.abort();
      try {
        await reader.cancel();
      } catch {}
      await pump.catch(() => {});
    },
  };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return "";
}

function sendOpenAiSseResponse(res: http.ServerResponse, content: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const chunk1 = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "gpt-4.1",
    choices: [
      {
        index: 0,
        delta: { role: "assistant", content },
        finish_reason: null,
      },
    ],
  };
  const chunk2 = {
    id: chunk1.id,
    object: "chat.completion.chunk",
    created: chunk1.created,
    model: "gpt-4.1",
    choices: [
      {
        index: 0,
        delta: {},
        finish_reason: "stop",
      },
    ],
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write("data: [DONE]\n\n");
  res.end();
}

describe("M5-I2 Two-Stage Memory Synthesis & InfoPane / BotConfigureDialog Controller Suite", () => {
  let tmpRoot = "";
  let mockOpenAI: http.Server | undefined;
  let openAiPort = 0;

  let stage1ProposalBuilder: (input: {
    today: string;
    currentMemories: Array<{ id: string; content: string; kind: string; origin: string }>;
    newEvidence: Array<{ id: string; occurredAt: number; user: string; assistant: string }>;
  }) => { changes: any[] } = () => ({ changes: [] });

  let stage2VerifierBuilder: (input: {
    today: string;
    currentMemories: any[];
    evidence: any[];
    proposedChanges: any[];
  }) => { approved: boolean } = () => ({ approved: true });

  let chatReplyText = "Acknowledged. Two-Stage Memory Synthesis and InfoPane state synchronized.";
  const capturedStage1Calls: any[] = [];
  const capturedStage2Calls: any[] = [];

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i2-memory-"));

    mockOpenAI = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: any = {};
        try {
          parsed = JSON.parse(raw);
        } catch {}
        const messages: any[] = Array.isArray(parsed?.messages) ? parsed.messages : [];
        const sysText = messages
          .filter((m) => m?.role === "system")
          .map((m) => extractMessageText(m.content))
          .join("\n");
        const userText = messages
          .filter((m) => m?.role === "user")
          .map((m) => extractMessageText(m.content))
          .join("\n");

        if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_V1>>")) {
          const payload = JSON.parse(userText);
          capturedStage1Calls.push(payload);
          const proposal = stage1ProposalBuilder(payload);
          sendOpenAiSseResponse(res, JSON.stringify(proposal));
          return;
        }

        if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>>")) {
          const payload = JSON.parse(userText);
          capturedStage2Calls.push(payload);
          const verdict = stage2VerifierBuilder(payload);
          sendOpenAiSseResponse(res, JSON.stringify(verdict));
          return;
        }

        sendOpenAiSseResponse(res, chatReplyText);
      });
    });

    await new Promise<void>((resolve) => mockOpenAI!.listen(0, "127.0.0.1", () => resolve()));
    openAiPort = (mockOpenAI.address() as AddressInfo).port;
  });

  after(async () => {
    if (mockOpenAI) {
      await new Promise<void>((resolve) => mockOpenAI!.close(() => resolve()));
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("Test 1: Two-Stage Memory Synthesis (Stage 1 proposal -> Stage 2 audit approve & reject rollback -> FileMemoryStore explicit protection & tombstones) + Tag-8 memoryFacts fan-out + Team promotion", async () => {
    const dataDir = path.join(tmpRoot, "test1-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: "m5-test1-password",
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
      OPENAI_API_KEY: "sk-m5-test1",
      OPENAI_MODEL: "gpt-4.1",
    });

    const service = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 5_000 },
    });
    const memCtrl = mountMemoryControllerOnService(service, {
      synthesisDebounceMs: 30,
      synthesisRetryAttempts: 2,
    });
    let watchA: WatchCollector | undefined;

    try {
      const memoryExt = (service.host.extensions as any).api("memory");
      assert.ok(
        memoryExt?.synthesisService != null,
        "registerMemoryController must self-activate Two-Stage MemorySynthesisService",
      );

      const tokenA = mintTenantJwt(service.config.jwtSecret, 1);
      const createA1 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Memory Synthesis Bot A1" },
        tokenA,
      );
      assert.equal(createA1.status, 200);
      const agentA1 = String(createA1.data?.agent?.agentId ?? "");
      assert.ok(agentA1.length > 0);

      const createA2 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Companion Bot A2" },
        tokenA,
      );
      assert.equal(createA2.status, 200);
      const agentA2 = String(createA2.data?.agent?.agentId ?? "");
      assert.ok(agentA2.length > 0);

      watchA = await openWatchStreamCollector(service.listenUrl, tokenA, [agentA1, agentA2]);

      // 1A. Explicit memory write (`origin = "explicit"`) + Tag-8 `["memoryFacts"]`
      const explicitFact = "User prefers strict TypeScript with zero implicit any";
      const explicitWrite = await memCtrl.applyExplicitMemoryAction({
        agentId: agentA1,
        action: "write",
        fact: explicitFact,
        tier: "profile",
        scope: "agent",
      });
      assert.equal(explicitWrite.ok, true);
      assert.equal(explicitWrite.factId, memoryIdFor(explicitFact));

      const agentA1MemDir = path.join(service.config.cursorScratchDir, "agents", agentA1, "memory");
      assert.equal(
        fs.existsSync(
          path.join(agentA1MemDir, ".dreaming", "explicit", `${explicitWrite.factId}.memory`),
        ),
        true,
        "Explicit write must stamp .dreaming/explicit/<sha1_16>.memory",
      );

      await waitFor(
        () =>
          watchA!.frames.some(
            (f) =>
              f?.frame?.case === "agentStateChanged" &&
              f.frame.value.agentId === agentA1 &&
              f.frame.value.families.includes("memoryFacts"),
          ),
        4_000,
        25,
        "Tag-8 memoryFacts frame after explicit write",
      );

      // 1B. Stage 1 Proposal -> Stage 2 Independent Verification REJECTION (`{"approved": false}`)
      capturedStage1Calls.length = 0;
      capturedStage2Calls.length = 0;
      const framesBeforeReject = watchA.frames.length;

      stage1ProposalBuilder = ({ newEvidence }) => ({
        changes: [
          {
            action: "create",
            content: "Unverified hallucinated secret preference that Stage 2 must reject",
            kind: "profile",
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
        ],
      });
      stage2VerifierBuilder = () => ({ approved: false });

      memCtrl.recordTurnForSynthesis({
        agentId: agentA1,
        userText: "Could you summarize the memory protocol verification gates?",
        assistantText: "Stage 2 audits every Stage 1 proposal independently.",
      });
      const rejectOutcomes = await memCtrl.flushSynthesisNow();
      assert.deepEqual(rejectOutcomes, ["rejected"]);
      assert.ok(capturedStage1Calls.length >= 2, "Expected Stage 1 retry attempts on rejection");
      assert.ok(capturedStage2Calls.length >= 2, "Expected Stage 2 verification calls");

      const listAfterReject = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
        { agentId: agentA1 },
        tokenA,
      );
      assert.equal(listAfterReject.status, 200);
      assert.equal(
        (listAfterReject.data.memories ?? []).some((m: any) =>
          String(m.text).includes("hallucinated"),
        ),
        false,
        "Rejected Stage 1 proposal must NEVER commit to FileMemoryStore",
      );
      assert.equal(
        watchA.frames
          .slice(framesBeforeReject)
          .some((f) => f?.frame?.case === "agentStateChanged"),
        false,
        "Rejected synthesis pass must NOT emit Tag-8 agentStateChanged",
      );

      // 1C. Stage 1 Proposal -> Stage 2 Independent Verification APPROVAL (`{"approved": true}`) -> Commit
      capturedStage1Calls.length = 0;
      capturedStage2Calls.length = 0;
      const framesBeforeCommit = watchA.frames.length;

      const synthProfileFact = "Architecting OpenGrokBotService v0.5.0 with ConnectRPC and SQLite WAL";
      const synthLogFact = "Benchmarking p99 WatchGrokBotTranscripts Tag-8 invalidation latency";

      stage1ProposalBuilder = ({ newEvidence }) => ({
        changes: [
          {
            action: "create",
            content: synthProfileFact,
            kind: "profile",
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
          {
            action: "create",
            content: synthLogFact,
            kind: "log",
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
        ],
      });
      stage2VerifierBuilder = () => ({ approved: true });

      memCtrl.recordTurnForSynthesis({
        agentId: agentA1,
        userText:
          "Remember that I am architecting OpenGrokBotService v0.5.0 with ConnectRPC and SQLite WAL, and benchmarking p99 WatchGrokBotTranscripts Tag-8 invalidation latency.",
        assistantText: "Got it, capturing those project details.",
      });
      const commitOutcomes = await memCtrl.flushSynthesisNow();
      assert.deepEqual(commitOutcomes, ["committed"]);
      assert.equal(capturedStage1Calls.length, 1);
      assert.equal(capturedStage2Calls.length, 1);

      assert.equal(
        fs.existsSync(
          path.join(
            agentA1MemDir,
            ".dreaming",
            "synthesized",
            `${memoryIdFor(synthProfileFact)}.memory`,
          ),
        ),
        true,
        "Synthesized fact must stamp .dreaming/synthesized/<sha1_16>.memory",
      );

      await waitFor(
        () =>
          watchA!.frames
            .slice(framesBeforeCommit)
            .some(
              (f) =>
                f?.frame?.case === "agentStateChanged" &&
                f.frame.value.agentId === agentA1 &&
                f.frame.value.families.includes("memoryFacts"),
            ),
        4_000,
        25,
        "Tag-8 memoryFacts frame after committed Two-Stage synthesis",
      );

      // 1D. Explicit memory protection: synthesis attempting to remove an `origin="explicit"` fact fails closed
      stage1ProposalBuilder = ({ newEvidence }) => ({
        changes: [
          {
            action: "remove",
            id: explicitWrite.factId,
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
        ],
      });
      stage2VerifierBuilder = () => ({ approved: true });

      memCtrl.recordTurnForSynthesis({
        agentId: agentA1,
        userText: "Maybe I do not care about TypeScript strictness anymore?",
        assistantText: "Noted.",
      });
      const explicitProtectOutcomes = await memCtrl.flushSynthesisNow();
      assert.deepEqual(explicitProtectOutcomes, ["invalid-output"]);

      // 1E. Tombstone shielding: forgetting `synthLogFact` blocks future synthesis from re-creating it
      const forgetRes = await memCtrl.applyExplicitMemoryAction({
        agentId: agentA1,
        action: "forget",
        fact: synthLogFact,
        scope: "agent",
      });
      assert.equal(forgetRes.ok, true);
      assert.equal(
        fs.existsSync(
          path.join(
            agentA1MemDir,
            ".dreaming",
            "tombstones",
            `${memoryIdFor(synthLogFact)}.deleted`,
          ),
        ),
        true,
        "Forgetting a fact must write .dreaming/tombstones/<sha1_16>.deleted",
      );

      const secondSynthFact = "Prefers deterministic integration tests without global host side effects";
      stage1ProposalBuilder = ({ newEvidence }) => ({
        changes: [
          {
            action: "create",
            content: synthLogFact, // Tombstoned! Must be silently skipped
            kind: "log",
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
          {
            action: "create",
            content: secondSynthFact,
            kind: "profile",
            sourceEvidenceIds: [newEvidence[0]!.id],
          },
        ],
      });
      stage2VerifierBuilder = () => ({ approved: true });

      memCtrl.recordTurnForSynthesis({
        agentId: agentA1,
        userText:
          "I prefer deterministic integration tests without global host side effects across parallel runs.",
        assistantText: "Understood.",
      });
      const tombstoneOutcomes = await memCtrl.flushSynthesisNow();
      assert.deepEqual(tombstoneOutcomes, ["committed"]);

      const listAfterTombstone = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
        { agentId: agentA1 },
        tokenA,
      );
      assert.equal(listAfterTombstone.status, 200);
      const textsAfterTombstone = (listAfterTombstone.data.memories ?? []).map((m: any) =>
        String(m.text),
      );
      assert.equal(
        textsAfterTombstone.includes(explicitFact),
        true,
        "Explicit fact must remain protected from synthesis removal",
      );
      assert.equal(
        textsAfterTombstone.includes(synthLogFact),
        false,
        "Tombstoned fact must remain blocked from re-synthesis",
      );
      assert.equal(textsAfterTombstone.includes(synthProfileFact), true);
      assert.equal(textsAfterTombstone.includes(secondSynthFact), true);

      // 1F. `scope: "user"` shared memory fan-out across owned agents (`agentA1` & `agentA2`, zero empty agentId)
      const framesBeforeUserScope = watchA.frames.length;
      const sharedUserFact = "Primary engineering timezone is Asia/Shanghai (UTC+8)";
      const userScopeWrite = await memCtrl.applyUpdateStateAction({
        target: "memory",
        agentId: agentA1,
        action: "write",
        fact: sharedUserFact,
        tier: "profile",
        scope: "user",
      });
      assert.equal(userScopeWrite.ok, true);

      await waitFor(() => {
        const recent = watchA!.frames
          .slice(framesBeforeUserScope)
          .filter((f) => f?.frame?.case === "agentStateChanged");
        const ids = new Set(recent.map((f) => f.frame.value.agentId));
        return ids.has(agentA1) && ids.has(agentA2);
      }, 4_000);

      const emptyAgentFrames = watchA.frames.filter(
        (f) => f?.frame?.case === "agentStateChanged" && !f.frame.value.agentId,
      );
      assert.equal(emptyAgentFrames.length, 0, "Must NEVER emit Tag-8 with empty agentId");

      const listOnA2 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
        { agentId: agentA2 },
        tokenA,
      );
      assert.equal(listOnA2.status, 200);
      assert.equal(
        (listOnA2.data.memories ?? []).some((m: any) => m.text === sharedUserFact),
        true,
        "Owned companion agentA2 must aggregate Tenant A's scope='user' shared memory",
      );

      // 1G. `PromoteGrokBotMemoriesToTeam` & `GetGrokBotTeamContextSummary`
      const promoteFactId = memoryIdFor(synthProfileFact);
      const promote1 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/PromoteGrokBotMemoriesToTeam",
        { agentId: agentA1, factIds: [promoteFactId] },
        tokenA,
      );
      assert.equal(promote1.status, 200);
      assert.equal((promote1.data.created ?? []).length, 1);
      assert.equal(promote1.data.created[0].factId, promoteFactId);

      const promote2 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/PromoteGrokBotMemoriesToTeam",
        { agentId: agentA1, factIds: [promoteFactId] },
        tokenA,
      );
      assert.equal(promote2.status, 200);
      assert.equal((promote2.data.alreadyInTeam ?? []).length, 1);

      const teamSummary = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/GetGrokBotTeamContextSummary",
        { agentId: agentA1 },
        tokenA,
      );
      assert.equal(teamSummary.status, 200);
      assert.equal(teamSummary.data.stale ?? false, false);
      assert.equal(teamSummary.data.memoryCount, 1);
      assert.equal((teamSummary.data.learned ?? []).length, 1);
      assert.equal(teamSummary.data.learned[0].factId, promoteFactId);
      assert.ok(String(teamSummary.data.summary?.prose ?? "").includes(synthProfileFact));
    } finally {
      await watchA?.close();
      memCtrl.close();
      await service.shutdown();
    }
  });

  it("Test 2: Skills & Plugins CRUD (non-null marketplace, pluginId >= 1n, marksReferenceRemovals, Aborted optimistic lock, Tag-8 botSkills) + Files/Library presigned CRUD (Tag-8 libraryFiles) + Subagents", async () => {
    const dataDir = path.join(tmpRoot, "test2-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: "m5-test2-password",
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
      OPENAI_API_KEY: "sk-m5-test2",
      OPENAI_MODEL: "gpt-4.1",
    });

    const service = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 5_000 },
    });
    const memCtrl = mountMemoryControllerOnService(service);
    let watch: WatchCollector | undefined;

    try {
      const token = mintTenantJwt(service.config.jwtSecret, 1);
      const created = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Skills & Library Bot" },
        token,
      );
      assert.equal(created.status, 200);
      const agentId = String(created.data.agent.agentId);

      watch = await openWatchStreamCollector(service.listenUrl, token, [agentId]);

      // 2A. AddGrokBotAgentSkill -> wire invariants & Tag-8 `["botSkills"]` (never `"skills"`)
      const addRes = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
        {
          agentId,
          name: "connectrpc-wire-audit",
          description: "Audits ConnectRPC Protobuf wire compatibility against Grok Bot 1.17.0",
          content: "# ConnectRPC Wire Audit\n\nVerify marketplace, pluginId >= 1, and Tag-8 families.",
        },
        token,
      );
      assert.equal(addRes.status, 200);
      assert.ok(addRes.data.marketplace, "AddGrokBotAgentSkill must return non-null marketplace");
      assert.ok(BigInt(addRes.data.marketplace.marketplaceId) >= 1n);
      assert.equal(Array.isArray(addRes.data.plugins), true);
      assert.ok(BigInt(addRes.data.plugins[0].pluginId) >= 1n, "pluginId must be >= 1n");
      assert.equal(addRes.data.plugins[0].isBotSkills, true);
      assert.ok(addRes.data.skill, "AddGrokBotAgentSkill must return non-null skill");
      assert.equal(addRes.data.skill.name, "connectrpc-wire-audit");

      await waitFor(() =>
        watch!.frames.some(
          (f) =>
            f?.frame?.case === "agentStateChanged" &&
            f.frame.value.agentId === agentId &&
            f.frame.value.families.includes("botSkills"),
        ),
      );
      assert.equal(
        watch.frames.some(
          (f) =>
            f?.frame?.case === "agentStateChanged" &&
            f.frame.value.families.includes("skills"),
        ),
        false,
        "Must NEVER emit legacy 'skills' family (dropped by temporal coordinator)",
      );

      // ListGrokBotAgentBotSkills (`marksReferenceRemovals: true`) & GetGrokBotAgentPlugins
      const listBotSkills = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentBotSkills",
        { agentId },
        token,
      );
      assert.equal(listBotSkills.status, 200);
      assert.equal(listBotSkills.data.marksReferenceRemovals, true);
      assert.equal(listBotSkills.data.skills.length, 1);

      const getPlugins = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/GetGrokBotAgentPlugins",
        { agentId, includeMcpConfig: false },
        token,
      );
      assert.equal(getPlugins.status, 200);
      assert.ok(getPlugins.data.marketplace);
      assert.ok(BigInt(getPlugins.data.plugins[0].pluginId) >= 1n);
      assert.equal(getPlugins.data.plugins[0].isBotSkills, true);

      // UpdateGrokBotAgentSkill optimistic concurrency conflict -> 409 `aborted`
      const staleUpdate = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotAgentSkill",
        {
          agentId,
          name: "connectrpc-wire-audit",
          content: "# Overwrite attempt",
          expectedContent: "STALE_CONTENT_THAT_DOES_NOT_MATCH",
        },
        token,
      );
      assert.equal(staleUpdate.status, 409);
      assert.equal(staleUpdate.data.code, "aborted");

      // UpdateGrokBotAgentSkill valid optimistic lock -> 200 OK
      const validUpdate = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/UpdateGrokBotAgentSkill",
        {
          agentId,
          name: "connectrpc-wire-audit",
          description: "Updated wire audit skill v2",
          content: "# ConnectRPC Wire Audit v2\n\nAll wire invariants verified.",
          expectedContent: addRes.data.skill.content,
        },
        token,
      );
      assert.equal(validUpdate.status, 200);
      assert.ok(validUpdate.data.marketplace);
      assert.ok(validUpdate.data.skill);
      assert.ok(String(validUpdate.data.skill.content).includes("Wire Audit v2"));

      // Skill files & revisions companion RPCs
      const revs = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotSkillRevisions",
        { agentId, name: "connectrpc-wire-audit" },
        token,
      );
      assert.equal(revs.status, 200);
      assert.equal(revs.data.revisions.length, 2);

      const readFile = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ReadGrokBotSkillFile",
        { agentId, scope: 2, skillId: "connectrpc-wire-audit", path: "SKILL.md" },
        token,
      );
      assert.equal(readFile.status, 200);
      assert.ok(readFile.data.file?.sha256);

      const saveStale = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/SaveGrokBotSkillFile",
        {
          agentId,
          scope: 2,
          skillId: "connectrpc-wire-audit",
          path: "SKILL.md",
          text: "# Stale save",
          openedSha256: "0000000000000000000000000000000000000000000000000000000000000000",
        },
        token,
      );
      assert.equal(saveStale.status, 200);
      assert.ok(saveStale.data.stale, "Mismatched openedSha256 must return oneof stale");

      const saveOk = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/SaveGrokBotSkillFile",
        {
          agentId,
          scope: 2,
          skillId: "connectrpc-wire-audit",
          path: "helper.sh",
          text: "#!/usr/bin/env bash\necho ok\n",
          openedSha256: "",
        },
        token,
      );
      assert.equal(saveOk.status, 200);
      assert.ok(saveOk.data.saved, "Matching openedSha256 must return oneof saved");

      // MakeGrokBotAgentSkillPrivate -> moves to ListGrokBotUserSkills; plus UpdateState(skill) & RemoveGrokBotAgentSkill
      const makePriv = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/MakeGrokBotAgentSkillPrivate",
        { agentId, name: "connectrpc-wire-audit" },
        token,
      );
      assert.equal(makePriv.status, 200);
      assert.ok(makePriv.data.skillId);

      const userSkills = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserSkills",
        {},
        token,
      );
      assert.equal(userSkills.status, 200);
      assert.equal(userSkills.data.skills.length, 1);

      await memCtrl.applyUpdateStateAction({
        target: "skill",
        agentId,
        action: "write",
        name: "temp-bot-skill",
        description: "Temporary skill via UpdateState",
        body: "Run lint before commit.",
      });
      const removeRes = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/RemoveGrokBotAgentSkill",
        { agentId, name: "temp-bot-skill" },
        token,
      );
      assert.equal(removeRes.status, 200);
      assert.ok(removeRes.data.marketplace);
      assert.equal((removeRes.data.plugins[0].skills ?? []).length, 0);

      // 2B. Files / Library CRUD (`Begin` -> `PUT /blobs/*` -> `Finish` -> `List` -> `ResolveReads` -> `Delete`) & Tag-8 `["libraryFiles"]`
      const oversizeBegin = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
        {
          agentId,
          fileName: "too-big.bin",
          sizeBytes: String(26 * 1024 * 1024),
          contentType: "application/octet-stream",
        },
        token,
      );
      assert.equal(oversizeBegin.status, 400);

      const filePayload = Buffer.from(
        "# M5 Library Architecture Notes\n\nVerified presigned PUT upload & Tag-8 libraryFiles invalidation.\n",
        "utf8",
      );
      const fileSha = crypto.createHash("sha256").update(filePayload).digest("hex");

      const beginUpload = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
        {
          agentId,
          fileName: "m5-library-notes.md",
          sizeBytes: String(filePayload.byteLength),
          sha256Hex: fileSha,
          contentType: "text/markdown",
        },
        token,
      );
      assert.equal(beginUpload.status, 200);
      assert.equal(beginUpload.data.finalName, "m5-library-notes.md");
      assert.ok(String(beginUpload.data.url).includes("/blobs/"));

      const putRes = await fetch(String(beginUpload.data.url), {
        method: "PUT",
        headers: beginUpload.data.headers ?? { "content-type": "text/markdown" },
        body: filePayload,
      });
      assert.ok(putRes.status === 200 || putRes.status === 201 || putRes.status === 204);

      const framesBeforeFileFinish = watch.frames.length;
      const finishUpload = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/FinishGrokBotAgentFileUpload",
        {
          agentId,
          uploadToken: beginUpload.data.uploadToken,
        },
        token,
      );
      assert.equal(finishUpload.status, 200);
      assert.ok(finishUpload.data.file, "FinishGrokBotAgentFileUpload must return non-null file");
      assert.equal(finishUpload.data.file.name, "m5-library-notes.md");
      assert.equal(finishUpload.data.file.etag, fileSha);

      await waitFor(() =>
        watch!.frames
          .slice(framesBeforeFileFinish)
          .some(
            (f) =>
              f?.frame?.case === "agentStateChanged" &&
              f.frame.value.agentId === agentId &&
              f.frame.value.families.includes("libraryFiles"),
          ),
      );

      const listFiles = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentFiles",
        { agentId, pageToken: "" },
        token,
      );
      assert.equal(listFiles.status, 200);
      assert.equal(listFiles.data.canEdit, true);
      assert.equal(listFiles.data.files.length, 1);
      assert.equal(Number(listFiles.data.totalBytes), filePayload.byteLength);

      const resolvedReads = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ResolveGrokBotAgentFileReads",
        { agentId, store: 1, paths: ["files/m5-library-notes.md"] },
        token,
      );
      assert.equal(resolvedReads.status, 200);
      assert.equal(resolvedReads.data.reads.length, 1);
      const getBlobRes = await fetch(String(resolvedReads.data.reads[0].url));
      assert.equal(getBlobRes.status, 200);
      assert.equal(await getBlobRes.text(), filePayload.toString("utf8"));

      const delFile = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgentFile",
        { agentId, name: "m5-library-notes.md" },
        token,
      );
      assert.equal(delFile.status, 200);

      const listAfterDel = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentFiles",
        { agentId, pageToken: "" },
        token,
      );
      assert.equal(listAfterDel.status, 200);
      assert.equal((listAfterDel.data.files ?? []).length, 0);

      // 2C. Running Subagents lifecycle & live activity Tag-8 frames
      const framesBeforeSub = watch.frames.length;
      await memCtrl.upsertRunningSubagent(agentId, {
        subagentId: "sub_audit_1",
        subagentType: "task",
        title: "Auditing InfoPane RPC descriptors",
        startedAtMs: Date.now(),
      });
      await waitFor(() =>
        watch!.frames
          .slice(framesBeforeSub)
          .some(
            (f) =>
              f?.frame?.case === "agentStateChanged" &&
              f.frame.value.families.includes("subagents"),
          ),
      );

      const subList1 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotSubagents",
        { agentId },
        token,
      );
      assert.equal(subList1.status, 200);
      assert.equal(subList1.data.subagents.length, 1);

      const framesBeforeDelta = watch.frames.length;
      await memCtrl.upsertRunningSubagent(agentId, {
        subagentId: "sub_audit_1",
        subagentType: "task",
        title: "Auditing InfoPane RPC descriptors",
        startedAtMs: Date.now(),
        activity: {
          kind: "tool",
          tool: "Grep",
          detail: "Scanning proto descriptors",
          callId: "call_1",
        },
      });
      await waitFor(() =>
        watch!.frames
          .slice(framesBeforeDelta)
          .some(
            (f) =>
              f?.frame?.case === "agentStateChanged" &&
              f.frame.value.families.length === 0 &&
              f.frame.value.subagentActivity?.length === 1,
          ),
      );

      await memCtrl.removeRunningSubagent(agentId, "sub_audit_1");
      const subList2 = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotSubagents",
        { agentId },
        token,
      );
      assert.equal(subList2.status, 200);
      assert.equal((subList2.data.subagents ?? []).length, 0);
    } finally {
      await watch?.close();
      memCtrl.close();
      await service.shutdown();
    }
  });

  it("Test 3: Multi-tenant security red-team (401 unauthenticated, 403 cross-tenant RBAC, zero cross-tenant leakage of scope='user' shared memories across ListGrokBotUserBotMemories & Watch streams)", async () => {
    const dataDir = path.join(tmpRoot, "test3-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: "m5-test3-password",
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
      OPENAI_API_KEY: "sk-m5-test3",
      OPENAI_MODEL: "gpt-4.1",
    });

    const service = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 5_000 },
    });
    const memCtrl = mountMemoryControllerOnService(service);
    let watchA: WatchCollector | undefined;
    let watchB: WatchCollector | undefined;

    try {
      const tokenA = mintTenantJwt(service.config.jwtSecret, 1);
      const tokenB = mintTenantJwt(service.config.jwtSecret, 2);

      const createA = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Tenant A Private Bot" },
        tokenA,
      );
      assert.equal(createA.status, 200);
      const agentA = String(createA.data.agent.agentId);

      const createB = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Tenant B Private Bot" },
        tokenB,
      );
      assert.equal(createB.status, 200);
      const agentB = String(createB.data.agent.agentId);

      // 3A. Unauthenticated requests -> 401 Unauthenticated
      for (const [proc, payload] of [
        ["aiserver.v1.GrokBotService/ListGrokBotUserBotMemories", { agentId: agentA }],
        [
          "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
          { agentId: agentA, name: "unauth", content: "bad" },
        ],
        ["aiserver.v1.GrokBotService/ListGrokBotAgentFiles", { agentId: agentA }],
        [
          "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
          { agentId: agentA, fileName: "a.txt", sizeBytes: "4" },
        ],
      ] as const) {
        const noAuth = await callConnectJson(service.listenUrl, proc, payload);
        assert.equal(noAuth.status, 401, `Expected 401 without token on ${proc}`);
        const badAuth = await callConnectJson(service.listenUrl, proc, payload, "invalid.jwt.token");
        assert.equal(badAuth.status, 401, `Expected 401 with forged token on ${proc}`);
      }

      // Seed Tenant A memories (`scope: "agent"` AND `scope: "user"`), skills, and files
      watchA = await openWatchStreamCollector(service.listenUrl, tokenA, [agentA]);
      watchB = await openWatchStreamCollector(service.listenUrl, tokenB, [agentB]);
      const watchBBaselineCount = watchB.frames.length;

      const secretTenantAUserFact =
        "TENANT-A-TOP-SECRET-SHARED-USER-MEMORY-KEY-99481-NEVER-LEAK";
      const secretTenantAAgentFact =
        "TENANT-A-PRIVATE-AGENT-MEMORY-INTERNAL-ROADMAP-2027";

      await memCtrl.applyExplicitMemoryAction({
        agentId: agentA,
        action: "write",
        fact: secretTenantAUserFact,
        tier: "profile",
        scope: "user",
      });
      await memCtrl.applyExplicitMemoryAction({
        agentId: agentA,
        action: "write",
        fact: secretTenantAAgentFact,
        tier: "profile",
        scope: "agent",
      });

      const addSkillA = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
        {
          agentId: agentA,
          name: "tenant-a-proprietary-skill",
          description: "Confidential Tenant A skill",
          content: "# Confidential Skill\n\nInternal deployment runbook.",
        },
        tokenA,
      );
      assert.equal(addSkillA.status, 200);

      const beginFileA = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
        {
          agentId: agentA,
          fileName: "tenant-a-secret.txt",
          sizeBytes: "19",
          contentType: "text/plain",
        },
        tokenA,
      );
      assert.equal(beginFileA.status, 200);
      await fetch(String(beginFileA.data.url), {
        method: "PUT",
        headers: { "content-type": "text/plain" },
        body: Buffer.from("TENANT_A_SECRET_DOC", "utf8"),
      });

      // Cross-tenant uploadToken hijack attempt by Tenant B -> 403 PermissionDenied
      const hijackFinish = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/FinishGrokBotAgentFileUpload",
        { agentId: agentB, uploadToken: beginFileA.data.uploadToken },
        tokenB,
      );
      assert.equal(hijackFinish.status, 403);

      const finishFileA = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/FinishGrokBotAgentFileUpload",
        { agentId: agentA, uploadToken: beginFileA.data.uploadToken },
        tokenA,
      );
      assert.equal(finishFileA.status, 200);

      // 3B. Tenant B querying or mutating Tenant A's agentA -> 403 PermissionDenied across ALL endpoints
      const crossTenantAttempts: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["aiserver.v1.GrokBotService/ListGrokBotUserBotMemories", { agentId: agentA }],
        ["aiserver.v1.GrokBotService/GetGrokBotTeamContextSummary", { agentId: agentA }],
        [
          "aiserver.v1.GrokBotService/PromoteGrokBotMemoriesToTeam",
          { agentId: agentA, factIds: [memoryIdFor(secretTenantAAgentFact)] },
        ],
        ["aiserver.v1.GrokBotService/ListGrokBotAgentBotSkills", { agentId: agentA }],
        ["aiserver.v1.GrokBotService/GetGrokBotAgentPlugins", { agentId: agentA }],
        [
          "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
          { agentId: agentA, name: "intruder-skill", content: "# Intruder" },
        ],
        [
          "aiserver.v1.GrokBotService/UpdateGrokBotAgentSkill",
          { agentId: agentA, name: "tenant-a-proprietary-skill", content: "# Tampered" },
        ],
        [
          "aiserver.v1.GrokBotService/RemoveGrokBotAgentSkill",
          { agentId: agentA, name: "tenant-a-proprietary-skill" },
        ],
        ["aiserver.v1.GrokBotService/ListGrokBotAgentFiles", { agentId: agentA }],
        [
          "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
          { agentId: agentA, fileName: "evil.txt", sizeBytes: "4" },
        ],
        [
          "aiserver.v1.GrokBotService/DeleteGrokBotAgentFile",
          { agentId: agentA, name: "tenant-a-secret.txt" },
        ],
        ["aiserver.v1.GrokBotService/ListGrokBotSubagents", { agentId: agentA }],
      ];

      for (const [proc, payload] of crossTenantAttempts) {
        const res = await callConnectJson(service.listenUrl, proc, payload, tokenB);
        assert.equal(
          res.status,
          403,
          `Expected 403 PermissionDenied when Tenant B invokes ${proc} on Tenant A's agent, got ${res.status}: ${JSON.stringify(res.data)}`,
        );
        assert.equal(res.data.code, "permission_denied");
      }

      // 3C. Tenant B querying its OWN `agentB` must NEVER see Tenant A's `scope: "user"` shared memory!
      const listMemoriesB = await callConnectJson(
        service.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
        { agentId: agentB },
        tokenB,
      );
      assert.equal(listMemoriesB.status, 200);
      assert.deepEqual(
        listMemoriesB.data.memories ?? [],
        [],
        "Tenant B's ListGrokBotUserBotMemories must contain ZERO leaked scope='user' shards from Tenant A",
      );

      // Wait until Tenant A's Watch stream definitely received all 4 Tag-8 mutations above
      await waitFor(
        () =>
          watchA!.frames.filter((f) => f?.frame?.case === "agentStateChanged").length >= 4,
        4_000,
      );
      await sleep(150);

      // Tenant B's live Watch stream must have received ZERO Tag-8 frames from Tenant A's mutations!
      const leakedWatchFramesOnB = watchB.frames
        .slice(watchBBaselineCount)
        .filter((f) => f?.frame?.case === "agentStateChanged");
      assert.deepEqual(
        leakedWatchFramesOnB,
        [],
        `Tenant B Watch stream must receive ZERO Tag-8 frames from Tenant A, got ${JSON.stringify(leakedWatchFramesOnB)}`,
      );
    } finally {
      await watchA?.close();
      await watchB?.close();
      memCtrl.close();
      await service.shutdown();
    }
  });

  it("Test 4: Real Grok Bot 1.17.0 desktop client BotConfigureDialog -> Memories tab & InfoPane E2E UI verification & screenshot", async () => {
    assert.equal(fs.existsSync(GROK_BOT_BIN), true, `Expected ${GROK_BOT_BIN}`);

    const adminPassword = "m5-i2-ui-password";
    const dataDir = path.join(tmpRoot, "test4-ui-data");
    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: dataDir,
      ADMIN_LOGIN_PASSWORD: adminPassword,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${openAiPort}/v1`,
      OPENAI_API_KEY: "sk-m5-ui",
      OPENAI_MODEL: "gpt-4.1",
    });

    const service = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 10_000 },
    });
    const memCtrl = mountMemoryControllerOnService(service, {
      synthesisDebounceMs: 25,
      synthesisRetryAttempts: 1,
    });

    // Enable `grok_bot_private_bot_own_skills` & M5 library/profile Statsig gates so personal bots
    // render the `InfoPane` configure wrench & `BotConfigureDialog` (`Tools | Skills | Memories | Automations`).
    const rawDispatcher = (service.httpServer as any).dispatcher;
    const origBootstrapStatsig = rawDispatcher.unary["aiserver.v1.AnalyticsService/BootstrapStatsig"];
    rawDispatcher.unary["aiserver.v1.AnalyticsService/BootstrapStatsig"] = async (
      req: any,
      ctx: any,
    ) => {
      const baseMsg = await origBootstrapStatsig(req, ctx);
      const parsedCfg = JSON.parse(String(baseMsg.config || "{}"));
      parsedCfg.feature_gates = parsedCfg.feature_gates ?? {};
      for (const gateName of [
        "grok_bot_private_bot_own_skills",
        "grok_bot_details_settings_tab",
        "grok_bot_bot_owned_routines",
        "grok_bot_library_writes",
        "grok_bot_profile_tabs",
        "grok_bot_profile_automations",
      ]) {
        parsedCfg.feature_gates[gateName] = {
          name: gateName,
          value: true,
          rule_id: "m5_default",
          secondary_exposures: [],
        };
      }
      const nextJson = JSON.stringify(parsedCfg);
      const nextHash = crypto.createHash("sha256").update(nextJson).digest("hex").slice(0, 16);
      return new ctx.method.O({
        config: nextJson,
        notModified: false,
        responseHash: nextHash,
      });
    };

    // Strictly isolated M5-I2 Xvfb display range: 133..142
    const displayNum = findFreeDisplay(133, 142);
    assert.ok(
      displayNum >= 133 && displayNum <= 142,
      `Display ${displayNum} outside M5-I2 dedicated range 133..142`,
    );
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync("/tmp/ogbs-m5-i2-ui-");
    const fakeBinDir = path.join(clientTmp, "bin");
    const browserUrlsLog = path.join(clientTmp, "opened-urls.log");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const xdgOpenStub = path.join(fakeBinDir, "xdg-open");
    fs.writeFileSync(
      xdgOpenStub,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$1" >> "${browserUrlsLog}"\nexit 0\n`,
      { mode: 0o755 },
    );

    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;

    try {
      const baseUrl = service.listenUrl;

      // Authenticate via Mode A PKCE as the real Owner profile (`userId=1`)
      const verifier = crypto.randomBytes(32).toString("base64url");
      const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
      const seedUuid = crypto.randomUUID();
      await fetch(
        `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(seedUuid)}&mode=login&redirectTarget=sand`,
      );
      await fetch(`${baseUrl}/loginDeepControl`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          uuid: seedUuid,
          challenge,
          password: adminPassword,
          action: "approve",
        }),
      });
      const pollSeed = (await (
        await fetch(
          `${baseUrl}/auth/poll?uuid=${encodeURIComponent(seedUuid)}&verifier=${encodeURIComponent(verifier)}`,
        )
      ).json()) as { accessToken: string };
      const ownerToken = pollSeed.accessToken;
      assert.ok(ownerToken.length > 20);

      // Create primary personal bot + companion bot with non-red avatar colors so TOP_RED_PX === 0 strictly detects error banners
      const createPrimary = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        {
          name: "Grok Memory Architect",
          avatarColor: "purple",
          description:
            "OpenGrokBotService v0.5.0 Two-Stage Memory Synthesis & Watch Tag-8 Controller:\n```ts\nregisterMemoryController(dispatcher, { synthesisDebounceMs: 15_000 })\n```",
        },
        ownerToken,
      );
      assert.equal(createPrimary.status, 200);
      const mainAgentId = String(createPrimary.data.agent.agentId || createPrimary.data.agent.id);
      assert.ok(mainAgentId.length > 0);

      const createCompanion = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Library & Skills Sentinel", avatarColor: "teal" },
        ownerToken,
      );
      assert.equal(createCompanion.status, 200);
      const companionAgentId = String(
        createCompanion.data.agent.agentId || createCompanion.data.agent.id,
      );
      assert.ok(companionAgentId.length > 0);

      service.serviceAdapter.setTermsSeenAtMs(Date.now());
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/MarkGrokBotTermsSeen",
        {},
        ownerToken,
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
        {
          pinnedAgents: { agentIds: [] },
          hasSeenOnboarding: true,
        },
        ownerToken,
      );

      // Seed rich 1:1 conversation bubbles into `SandAgentDb` -> `ServerTranscriptLedgerDb`
      const sessionStore = (service.host.sandHost.transcript as any).sessionStore;
      const tNow = Date.now();
      await sessionStore.withAgentDb(mainAgentId, async (db: any) => {
        db.appendTranscriptEntries([
          {
            kind: "message",
            id: "m5-user-1",
            role: "user",
            content:
              "Please synthesize our Milestone 5 Two-Stage Memory invariants, multi-tenant SQLite WAL isolation rules, and ConnectRPC Tag-8 invalidation architecture into long-term memory.",
            timestampMs: tNow - 8000,
          },
          {
            kind: "send-message",
            id: "m5-bot-1",
            timestampMs: tNow - 6000,
            message: {
              type: "text",
              content:
                "Two-Stage Memory Synthesis (`sand_memory_dreaming`) active:\n" +
                "• Stage 1 candidate proposal (`<<SAND_MEMORY_SYNTHESIS_V1>>`) + Stage 2 independent verification (`<<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>>`).\n" +
                "• Explicit memory immutability (`.dreaming/explicit`) and tombstone shielding (`.dreaming/tombstones`).\n" +
                "• Tenant-isolated Watch Tag-8 `agent_state_changed` invalidation for `memoryFacts`, `botSkills`, `libraryFiles`, and `subagents`.",
            },
          },
          {
            kind: "message",
            id: "m5-user-2",
            role: "user",
            content:
              "Also record my shared user preference: Asia/Shanghai (UTC+8) engineering schedule with strict TypeScript node:test verification.",
            timestampMs: tNow - 4000,
          },
          {
            kind: "send-message",
            id: "m5-bot-2",
            timestampMs: tNow - 2000,
            message: {
              type: "text",
              content:
                "Recorded! 6 memory facts (4 Two-Stage synthesized + 1 explicit Bot Memory + 1 Shared User Memory), 2 bot skills, and 2 library files are live in `BotConfigureDialog -> Memories` and `InfoPane`.",
            },
          },
        ]);
      });
      await service.host.flushTranscriptPublisher(mainAgentId);

      await waitFor(
        () => service.ledgerDb.listTranscriptEntries({ agentId: mainAgentId }).entries.length >= 4,
        6_000,
        50,
        "4 seeded conversation entries committed to ServerTranscriptLedgerDb",
      );

      // Run genuine Two-Stage Memory Synthesis (Stage 1 -> Stage 2 -> FileMemoryStore)
      const synthesizedFacts = [
        {
          content:
            "Principal systems engineer building OpenGrokBotService v0.5.0 on Linux with TypeScript and Node.js 24",
          kind: "profile",
        },
        {
          content:
            "Enforces two-stage memory synthesis (Stage 1 candidate proposal + Stage 2 independent verification gate)",
          kind: "profile",
        },
        {
          content:
            "Requires strict per-tenant RBAC isolation across user-memory shards, Watch Tag-8 frames, and presigned blobs",
          kind: "profile",
        },
        {
          content:
            "Implementing right-side InfoPane and BotConfigureDialog live invalidation for memoryFacts, botSkills, and libraryFiles",
          kind: "log",
        },
      ];

      stage1ProposalBuilder = ({ newEvidence }) => ({
        changes: synthesizedFacts.map((f) => ({
          action: "create",
          content: f.content,
          kind: f.kind,
          sourceEvidenceIds: [newEvidence[0]!.id],
        })),
      });
      stage2VerifierBuilder = () => ({ approved: true });

      memCtrl.recordTurnForSynthesis({
        agentId: mainAgentId,
        userText:
          "Record our Milestone 5 Two-Stage Memory Synthesis architecture and multi-tenant Watch Tag-8 invalidation rules.",
        assistantText: "Synthesizing enduring profile and project memory facts.",
      });
      const synthRes = await memCtrl.flushSynthesisNow();
      assert.deepEqual(synthRes, ["committed"]);

      // Add explicit Bot Memory + Shared User Memory (`scope: "user"`)
      await memCtrl.applyExplicitMemoryAction({
        agentId: mainAgentId,
        action: "write",
        fact: "Prefers concise root-cause diffs, zero global side effects, and binary-verified Protobuf schemas",
        tier: "profile",
        scope: "agent",
      });
      await memCtrl.applyExplicitMemoryAction({
        agentId: mainAgentId,
        action: "write",
        fact: "Shared user schedule: Asia/Shanghai (UTC+8) timezone with strict TypeScript node:test CI gates",
        tier: "profile",
        scope: "user",
      });

      for (const sk of [
        {
          name: "two-stage-memory-auditor",
          description: "Verifies Stage 1 proposal & Stage 2 verification markers and explicit tombstones",
          content: "# Two-Stage Memory Auditor\n\nChecks .dreaming/{explicit,synthesized,tombstones}.",
        },
        {
          name: "watch-tag8-verifier",
          description: "Audits WatchGrokBotTranscripts Tag-8 family tokens (memoryFacts, botSkills, libraryFiles)",
          content: "# Watch Tag-8 Verifier\n\nNever emit legacy 'skills' or empty agentId.",
        },
        {
          name: "tenant-rbac-enforcer",
          description: "Validates strict per-userId isolation across user-memory shards and presigned blobs",
          content: "# Tenant RBAC Enforcer\n\nEnforces 401 Unauthenticated and 403 PermissionDenied.",
        },
      ]) {
        const skRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
          { agentId: mainAgentId, ...sk },
          ownerToken,
        );
        assert.equal(skRes.status, 200);
      }

      for (const fileSpec of [
        {
          fileName: "spec-m5-two-stage-memory.md",
          body: "# Two-Stage Memory Spec\n\nStage 1 + Stage 2 independent verification.\n",
          contentType: "text/markdown",
        },
        {
          fileName: "tag8-family-matrix.json",
          body: JSON.stringify(
            { families: ["memoryFacts", "botSkills", "libraryFiles", "subagents"] },
            null,
            2,
          ),
          contentType: "application/json",
        },
        {
          fileName: "memory-synthesis-audit.pdf",
          body: "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n",
          contentType: "application/pdf",
        },
        {
          fileName: "tenant-shard-benchmark.csv",
          body: "metric,p50_ms,p99_ms\nListGrokBotUserBotMemories,1.2,3.8\nWatchTag8Fanout,0.4,1.1\n",
          contentType: "text/csv",
        },
      ]) {
        const buf = Buffer.from(fileSpec.body, "utf8");
        const sha = crypto.createHash("sha256").update(buf).digest("hex");
        const beg = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
          {
            agentId: mainAgentId,
            fileName: fileSpec.fileName,
            sizeBytes: String(buf.byteLength),
            sha256Hex: sha,
            contentType: fileSpec.contentType,
          },
          ownerToken,
        );
        assert.equal(beg.status, 200);
        await fetch(String(beg.data.url), {
          method: "PUT",
          headers: beg.data.headers ?? { "content-type": fileSpec.contentType },
          body: buf,
        });
        const fin = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/FinishGrokBotAgentFileUpload",
          { agentId: mainAgentId, uploadToken: beg.data.uploadToken },
          ownerToken,
        );
        assert.equal(fin.status, 200);
      }

      // Sanity-check ListGrokBotUserBotMemories returns all 6 facts (4 synthesized + 1 explicit bot + 1 shared user)
      const preCheck = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
        { agentId: mainAgentId },
        ownerToken,
      );
      assert.equal(preCheck.status, 200);
      assert.equal((preCheck.data.memories ?? []).length, 6);

      fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
      fs.mkdirSync(MAIN_REPO_SCREENSHOT_DIR, { recursive: true });

      // Launch dedicated Xvfb on `display` (133..142)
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

      const cdpSrv = http.createServer();
      await new Promise<void>((r) => cdpSrv.listen(0, "127.0.0.1", () => r()));
      const cdpPort = (cdpSrv.address() as AddressInfo).port;
      await new Promise<void>((r) => cdpSrv.close(() => r()));

      const recordedOffset = service.httpServer.getRecordedRequests().length;

      // Also pass `--force-dark-mode` so unmodified Grok Bot 1.17.0 renders crisp high-contrast dark theme cards (`CENTER_STD > 30`, `TOP_RED_PX === 0`)
      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--force-dark-mode",
          "--no-first-run",
          "--no-default-browser-check",
          `--remote-debugging-port=${cdpPort}`,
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
            SAND_BACKEND_URL: baseUrl,
            SAND_CURSOR_WEBSITE_URL: baseUrl,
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
          await sleep(250);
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
        () => Boolean(findOpenedLoginUrl()) || service.auth.listPendingChallenges().length > 0,
        12_000,
        120,
        `Grok Bot 1.17.0 /loginDeepControl trigger (stderr=${grokStderr.slice(0, 260)})`,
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
            password: adminPassword,
            action: "approve",
          }),
        });
        assert.equal(approve.status, 200);
      } else {
        const pending = service.auth.listPendingChallenges()[0]!;
        service.auth.approveChallenge(pending.uuid, adminPassword);
      }

      await waitFor(
        () => {
          const reqs = service.httpServer.getRecordedRequests().slice(recordedOffset);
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

      const measureFrameMetrics = (pngPath: string): { centerStd: number; topRedPx: number } => {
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
            pngPath,
          ],
          { stdio: "ignore" },
        );
        const raw = execFileSync(
          "python3",
          [
            "-c",
            `
from PIL import Image
import numpy as np, json, sys
arr = np.array(Image.open(sys.argv[1]))
center = arr[90:820, 280:1120]
center_std = float(center.std())
top = arr[0:90, 0:1440]
red_mask = (top[:,:,0].astype(int) > 190) & (top[:,:,0].astype(int) - top[:,:,1].astype(int) > 80) & (top[:,:,0].astype(int) - top[:,:,2].astype(int) > 80)
print(json.dumps({"centerStd": round(center_std, 2), "topRedPx": int(red_mask.sum())}))
`,
            pngPath,
          ],
          { encoding: "utf8" },
        ).trim();
        return JSON.parse(raw) as { centerStd: number; topRedPx: number };
      };

      try {
        let out = "";
        try {
          out = execFileSync(
            "/usr/bin/xdotool",
            ["search", "--onlyvisible", "--name", "Grok"],
            { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
          ).trim();
        } catch {}
        if (!out) {
          out = execFileSync(
            "/usr/bin/xdotool",
            ["search", "--onlyvisible", "--name", "."],
            { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
          ).trim();
        }
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          winId = mainWin;
          try {
            execFileSync("/usr/bin/xdotool", ["windowactivate", "--sync", mainWin], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
              timeout: 1_500,
            });
          } catch {}
          execFileSync(
            "/usr/bin/xdotool",
            ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
        }
      } catch {}
      await sleep(500);

      const evalInRenderer = async (jsExpr: string): Promise<any> => {
        try {
          const targetsRes = await fetch(`http://127.0.0.1:${cdpPort}/json`);
          if (!targetsRes.ok) return null;
          const targets = (await targetsRes.json()) as Array<{
            type?: string;
            url?: string;
            webSocketDebuggerUrl?: string;
          }>;
          const page =
            targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ??
            targets.find((t) => Boolean(t.webSocketDebuggerUrl));
          if (!page?.webSocketDebuggerUrl) return null;
          return await new Promise<any>((resolve) => {
            const ws = new WebSocket(page.webSocketDebuggerUrl!);
            const timer = setTimeout(() => {
              try { ws.close(); } catch {}
              resolve(null);
            }, 3_000);
            ws.addEventListener("open", () => {
              ws.send(
                JSON.stringify({
                  id: 1,
                  method: "Runtime.evaluate",
                  params: { expression: jsExpr, returnByValue: true, awaitPromise: true },
                }),
              );
            });
            ws.addEventListener("message", (ev) => {
              try {
                const msg = JSON.parse(String(ev.data));
                if (msg.id === 1) {
                  clearTimeout(timer);
                  try { ws.close(); } catch {}
                  resolve(msg.result?.result?.value ?? null);
                }
              } catch {}
            });
            ws.addEventListener("error", () => {
              clearTimeout(timer);
              resolve(null);
            });
          });
        } catch {
          return null;
        }
      };

      // Select our `Grok Memory Architect` conversation in left sidebar so 1:1 chat renders!
      const botRowCoord = await evalInRenderer(`(() => {
        const els = [...document.querySelectorAll('button, a, [role="listitem"], [role="option"]')];
        const hit = els.find(el => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const label = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).trim();
          return label.includes('Grok Memory Architect');
        });
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`);
      if (botRowCoord?.x && botRowCoord?.y) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(botRowCoord.x), String(botRowCoord.y), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } else {
        execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
      }

      // Wait until the 1:1 conversation messages actually render in the center chat pane!
      const chatProbePath = path.join(clientTmp, "chat-probe.png");
      await waitFor(
        async () => {
          const hasChatText = await evalInRenderer(
            `Boolean(document.body && document.body.innerText && document.body.innerText.includes('Two-Stage Memory Synthesis'))`,
          );
          const m = measureFrameMetrics(chatProbePath);
          return Boolean(hasChatText) && m.centerStd >= 12.0;
        },
        10_000,
        250,
        "1:1 conversation stream rendered in center chat pane",
      );

      // Click neutral safe whitespace inside chat header/margin to ensure keyboard focus
      execFileSync("/usr/bin/xdotool", ["mousemove", "520", "32", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
      await sleep(250);

      // 1. Expand right-side docked `InfoPane` via `Ctrl+Alt+B` (`sand.toggleInfo`) if not already open
      const infoAlreadyOpen = await evalInRenderer(`(() => {
        const btns = [...document.querySelectorAll('button')].filter(b => b.getBoundingClientRect().width > 0);
        return btns.some(b => {
          const r = b.getBoundingClientRect();
          return r.left > 1050 && /close/i.test(b.getAttribute('aria-label') || '') && !/window/i.test(b.getAttribute('aria-label') || '');
        });
      })()`);
      if (!infoAlreadyOpen) {
        execFileSync("/usr/bin/xdotool", ["key", "ctrl+alt+b"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
        await sleep(1100);
      }

      // 2. Open BotConfigureDialog / BotManageScreen (`InfoPane -> Manage` or `InfoPane -> Settings`)
      // and navigate to the Memories / Knowledge surface so `ListGrokBotUserBotMemories -> 200` fires
      // and renders all learned memory facts, skills, and library files!
      const beforeConfigureOffset = service.httpServer.getRecordedRequests().length;
      const listVisibleDomControls = async (): Promise<any[]> => {
        const res = await evalInRenderer(`(() => {
          return [...document.querySelectorAll('[role="tab"], button, [role="button"], a')]
            .map(el => {
              const r = el.getBoundingClientRect();
              return {
                id: el.id || '',
                role: el.getAttribute('role') || '',
                text: (el.textContent || '').trim().slice(0, 50),
                aria: el.getAttribute('aria-label') || '',
                title: el.getAttribute('title') || '',
                testid: el.getAttribute('data-testid') || '',
                x: Math.round(r.left + r.width / 2),
                y: Math.round(r.top + r.height / 2),
                left: Math.round(r.left),
                top: Math.round(r.top),
                w: Math.round(r.width),
                h: Math.round(r.height),
              };
            })
            .filter(b => b.w > 0 && b.h > 0);
        })()`);
        return Array.isArray(res) ? res : [];
      };

      const visibleBefore = await listVisibleDomControls();
      const manageBtn =
        visibleBefore.find((b) => /^manage$/i.test(b.aria || b.title || b.text)) ??
        visibleBefore.find((b) => /configure|manage bot/i.test(`${b.aria} ${b.title} ${b.text}`));

      if (manageBtn) {
        execFileSync(
          "/usr/bin/xdotool",
          ["mousemove", String(manageBtn.x), String(manageBtn.y), "click", "1"],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
        await sleep(1200);
      }

      // Check tabs on the opened dialog / manage screen (`Memories` tab or `Knowledge` / `General` tab containing `bot-profile-brain`)
      for (let step = 0; step < 3; step++) {
        const hasMemText = await evalInRenderer(
          `Boolean(document.body && document.body.innerText && (document.body.innerText.includes('OpenGrokBotService v0.5.0') || document.body.innerText.includes('Asia/Shanghai')))`,
        );
        const hasMemRpc = service.httpServer
          .getRecordedRequests()
          .slice(recordedOffset)
          .some((r) => r.url.includes("ListGrokBotUserBotMemories") && r.statusCode === 200);
        if (hasMemText && hasMemRpc) {
          break;
        }
        const controls = await listVisibleDomControls();
        const nextTab =
          controls.find((b) => b.id.endsWith("-tab-memories")) ??
          controls.find((b) => /^memories$/i.test(b.text)) ??
          controls.find((b) => b.role === "tab" && /memories|knowledge|brain|general/i.test(`${b.text} ${b.aria} ${b.id}`)) ??
          controls.find((b) => /memories|knowledge/i.test(`${b.text} ${b.aria} ${b.testid}`));
        if (nextTab) {
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", String(nextTab.x), String(nextTab.y), "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
          await sleep(1000);
        } else {
          break;
        }
      }

      // 3. Switch to `Memories` tab inside `BotConfigureDialog` (`Tools | Skills | Memories | Automations`)
      const hasMemoriesLoadedSinceConfigure = (): boolean =>
        service.httpServer
          .getRecordedRequests()
          .slice(beforeConfigureOffset)
          .some((r) => r.url.includes("ListGrokBotUserBotMemories") && r.statusCode === 200);

      const probeShot = path.join(clientTmp, "dialog-probe.png");
      measureFrameMetrics(probeShot);

      if (!hasMemoriesLoadedSinceConfigure()) {
        const candidatesRaw = execFileSync(
          "python3",
          [
            "-c",
            `
from PIL import Image
import numpy as np, sys

arr = np.array(Image.open(sys.argv[1]))
best_points = []
for y0 in range(60, 280, 10):
    band = arr[y0:y0+22, 280:1100]
    dark = (band.mean(axis=2) < 175)
    col_hits = np.where(dark.any(axis=0))[0]
    clusters = []
    for c in col_hits.tolist():
        if not clusters or c > clusters[-1][1] + 10:
            clusters.append([c, c])
        else:
            clusters[-1][1] = c
    clusters = [cl for cl in clusters if 16 <= (cl[1] - cl[0]) <= 140]
    if 3 <= len(clusters) <= 6:
        yc = y0 + 11
        for idx in [2, 1, 3, 0]:
            if idx < len(clusters):
                xc = 280 + (clusters[idx][0] + clusters[idx][1]) // 2
                best_points.append(f"{xc},{yc}")
seen = []
for pt in best_points:
    if pt not in seen:
        seen.append(pt)
print(" ".join(seen[:24]))
`,
            probeShot,
          ],
          { encoding: "utf8" },
        ).trim();

        for (const pt of candidatesRaw.split(/\s+/).filter(Boolean)) {
          if (hasMemoriesLoadedSinceConfigure()) break;
          const [px, py] = pt.split(",");
          if (!px || !py) continue;
          execFileSync("/usr/bin/xdotool", ["mousemove", px, py, "click", "1"], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
          await sleep(280);
        }
      }

      if (!hasMemoriesLoadedSinceConfigure()) {
        outer: for (const y of [125, 150, 175, 200, 225, 100, 250]) {
          for (const x of [530, 580, 630, 480, 680, 430, 730]) {
            if (hasMemoriesLoadedSinceConfigure()) break outer;
            execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
              env: { ...process.env, DISPLAY: display },
              stdio: "ignore",
            });
            await sleep(220);
          }
        }
      }

      await waitFor(
        () =>
          service.httpServer
            .getRecordedRequests()
            .slice(recordedOffset)
            .some((r) => r.url.includes("ListGrokBotUserBotMemories") && r.statusCode === 200),
        8_000,
        120,
        () =>
          `Grok Bot 1.17.0 BotConfigureDialog -> Memories tab ListGrokBotUserBotMemories 200 OK (seen=${JSON.stringify(
            service.httpServer
              .getRecordedRequests()
              .slice(beforeConfigureOffset)
              .map((r) => `${r.url.split("?")[0]}:${r.statusCode}`),
          )})`,
      );

      // Park cursor in bottom-left neutral margin and poll rendered frame until CENTER_STD >= 25.0
      execFileSync("/usr/bin/xdotool", ["mousemove", "40", "860"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });

      let finalMetrics = { centerStd: 0, topRedPx: 0 };
      await waitFor(
        () => {
          finalMetrics = measureFrameMetrics(SCREENSHOT_PATH);
          return finalMetrics.centerStd >= 25.0;
        },
        10_000,
        350,
        () =>
          `Rendered Memories dialog/panel CENTER_STD >= 25.0 (current=${JSON.stringify(finalMetrics)})`,
      );

      assert.ok(
        finalMetrics.centerStd >= 25.0,
        `Expected CENTER_STD >= 25.0, got ${finalMetrics.centerStd}`,
      );
      assert.equal(
        finalMetrics.topRedPx,
        0,
        `Expected TOP_RED_PX === 0 (zero error banners), got ${finalMetrics.topRedPx}`,
      );

      const stat = fs.statSync(SCREENSHOT_PATH);
      assert.ok(
        stat.size >= 45 * 1024,
        `Expected m5-i2-grokbot-117-memory.png >= 45KB, got ${stat.size}`,
      );

      if (path.resolve(SCREENSHOT_PATH) !== path.resolve(MAIN_REPO_SCREENSHOT_PATH)) {
        fs.copyFileSync(SCREENSHOT_PATH, MAIN_REPO_SCREENSHOT_PATH);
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
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      fs.rmSync(clientTmp, { recursive: true, force: true });
      memCtrl.close();
      await service.shutdown();
    }
  });
});
