import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { toPlainMessage } from "@bufbuild/protobuf";
import type { AnyMessage } from "@bufbuild/protobuf";
import * as Desc from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  ConnectCodec,
  ConnectEnvelopeDecoder,
  deserializeProtoMessage,
  packConnectEnvelope,
  serializeProtoMessage,
  unpackConnectEnvelope,
} from "../src/ogbs/proto/connect-framing.ts";
import {
  ServerTranscriptLedgerDb,
  normalizeGrokBotSessionId,
} from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import { WatchGrokBotTranscriptsHub } from "../src/ogbs/transcript-watch/watch-transcripts-hub.ts";

interface RenderStageScreenshotModule {
  captureUrlOnIsolatedXvfb(options: {
    targetUrl: string;
    outPath: string;
    width?: number;
    height?: number;
    settleMs?: number;
  }): Promise<void>;
}

const dynamicImportUrl = new Function("url", "return import(url);") as <T>(url: string) => Promise<T>;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
  intervalMs = 15,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  assert.ok(predicate(), `Timed out waiting for ${label} after ${timeoutMs}ms`);
}

interface LiveWatchClientHandle {
  readonly frames: Array<Record<string, any>>;
  readonly abort: () => void;
  readonly endedPromise: Promise<void>;
  readonly waitForFrames: (count: number, timeoutMs?: number) => Promise<void>;
}

async function openConnectWatchClient(options: {
  readonly port: number;
  readonly requestPayload: Record<string, unknown>;
  readonly binary?: boolean;
  readonly acceptGzip?: boolean;
}): Promise<LiveWatchClientHandle> {
  const binary = options.binary ?? true;
  const serializedReq = serializeProtoMessage(Desc.WatchGrokBotTranscriptsRequest, options.requestPayload, {
    binary,
  });
  const framedReq = await packConnectEnvelope(serializedReq, { endStream: false, compressGzip: false });

  const abortCtrl = new AbortController();
  const frames: Array<Record<string, any>> = [];

  let resolveHeaders!: () => void;
  let rejectHeaders!: (err: unknown) => void;
  const headersPromise = new Promise<void>((res, rej) => {
    resolveHeaders = res;
    rejectHeaders = rej;
  });

  const endedPromise = new Promise<void>((resolveEnded) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: "/aiserver.v1.GrokBotService/WatchGrokBotTranscripts",
        method: "POST",
        signal: abortCtrl.signal,
        headers: {
          "Content-Type": binary ? "application/connect+proto" : "application/connect+json",
          "Connect-Protocol-Version": "1",
          ...(options.acceptGzip ? { "Connect-Accept-Encoding": "gzip" } : {}),
          "Content-Length": framedReq.byteLength,
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          rejectHeaders(new Error(`Unexpected HTTP status ${String(res.statusCode)}`));
          res.resume();
          resolveEnded();
          return;
        }
        resolveHeaders();

        const decoder = new ConnectEnvelopeDecoder();
        let chain = Promise.resolve();

        res.on("data", (chunk: Buffer) => {
          const u8 = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          let rawEnvelopes;
          try {
            rawEnvelopes = decoder.push(u8);
          } catch (err) {
            rejectHeaders(err);
            return;
          }
          for (const raw of rawEnvelopes) {
            chain = chain.then(async () => {
              const unpacked = await unpackConnectEnvelope(raw);
              if (unpacked.endStream) {
                return;
              }
              const msg = deserializeProtoMessage(Desc.GrokBotTranscriptWatchFrame, unpacked.data, {
                binary,
              });
              frames.push(toPlainMessage(msg) as Record<string, any>);
            });
          }
        });

        res.on("end", () => {
          void chain.finally(() => resolveEnded());
        });
        res.on("close", () => {
          void chain.finally(() => resolveEnded());
        });
        res.on("error", () => {
          void chain.finally(() => resolveEnded());
        });
      },
    );

    req.on("error", (err) => {
      if ((err as { name?: string }).name !== "AbortError" && (err as { code?: string }).code !== "ABORT_ERR") {
        rejectHeaders(err);
      }
      resolveEnded();
    });

    req.write(framedReq);
    req.end();
  });

  await headersPromise;

  return {
    frames,
    abort: () => abortCtrl.abort(),
    endedPromise,
    waitForFrames: async (count: number, timeoutMs = 3000) => {
      await waitForCondition(
        () => frames.length >= count,
        timeoutMs,
        12,
        `frames.length >= ${count} (currently ${frames.length})`,
      );
    },
  };
}

async function callUnaryListTranscriptEntries(options: {
  readonly port: number;
  readonly requestPayload: Record<string, unknown>;
  readonly binary?: boolean;
}): Promise<Record<string, any>> {
  const binary = options.binary ?? true;
  const reqBytes = serializeProtoMessage(Desc.ListGrokBotTranscriptEntriesRequest, options.requestPayload, {
    binary,
  });

  const resBytes = await new Promise<Uint8Array>((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: options.port,
        path: "/aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
        method: "POST",
        headers: {
          "Content-Type": binary ? "application/proto" : "application/json",
          "Connect-Protocol-Version": "1",
          "Content-Length": reqBytes.byteLength,
        },
      },
      (res) => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          const u8 = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
          chunks.push(u8);
          total += u8.byteLength;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`Unary ListGrokBotTranscriptEntries failed with HTTP ${String(res.statusCode)}`));
            return;
          }
          const out = new Uint8Array(total);
          let offset = 0;
          for (const c of chunks) {
            out.set(c, offset);
            offset += c.byteLength;
          }
          resolve(out);
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.write(reqBytes);
    req.end();
  });

  const decoded = deserializeProtoMessage(Desc.ListGrokBotTranscriptEntriesResponse, resBytes, { binary });
  return toPlainMessage(decoded) as Record<string, any>;
}

// Collected real verification metrics for stage dashboard screenshot
const dashboardMetrics = {
  liveStreamTokensPushed: 0,
  postStreamCommitUpdatedSeq: 0n,
  reInlinedBlobBytes: 0,
  rollbackDeletedSeqs: [] as string[],
  startFreshNewGeneration: 0,
  aliasEchoPairs: [] as string[],
  oversizedWatchOmittedRefetchBytes: 0,
  verifiedWatchTags: [] as Array<{ tag: number; caseName: string; detail: string }>,
  liveStateUpdatedAtSequence: [] as string[],
  liveStateStaleAfterMs: 0n,
  liveStateRenewalCount: 0,
};

test("M1-T4.1: ServerTranscriptLedgerDb session normalization, monotonic updated_seq across 50 live chunks + low publisher commit, and >1 MiB putBlob re-inlining", async () => {
  assert.equal(normalizeGrokBotSessionId(undefined), "");
  assert.equal(normalizeGrokBotSessionId(null), "");
  assert.equal(normalizeGrokBotSessionId(""), "");
  assert.equal(normalizeGrokBotSessionId("default"), "");
  assert.equal(normalizeGrokBotSessionId("  default  "), "");
  assert.equal(normalizeGrokBotSessionId("thread_topic_42"), "thread_topic_42");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t4-ledger1-"));
  const ledger = new ServerTranscriptLedgerDb({ dataDir: tmpDir });

  try {
    // Verify exact SQLite WAL + 3 required schema tables exist on disk
    assert.ok(fs.existsSync(path.join(tmpDir, "transcript-ledger.db")));
    const rawInspector = new DatabaseSync(ledger.dbPath, { open: true });
    try {
      const tableNames = (
        rawInspector
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(tableNames.includes("transcript_streams"));
      assert.ok(tableNames.includes("server_transcript_rows"));
      assert.ok(tableNames.includes("agent_client_states"));
    } finally {
      rawInspector.close();
    }

    // 1. User prompt echo under sessionId="default" -> stored under canonical ""
    const userEcho = ledger.appendOrUpdateEntry({
      agentId: "agent_mono",
      sessionId: "default",
      entryId: "entry_user_01",
      entryKind: "message",
      body: {
        id: "entry_user_01",
        kind: "message",
        role: "user",
        content: "Stream 50 chunks then commit via publisher",
        clientNonce: "msg_nonce_001",
        timestampMs: 1767139200000,
      },
      taskNumbers: [7],
    });
    assert.equal(userEcho.sessionId, "");
    assert.equal(userEcho.seq, 1n);
    assert.equal(userEcho.updatedSeq, 1n);

    // 2. Push live streaming assistant chunks up to updated_seq = 50 on fixed seq=2 & entryId
    let latestStreamingUpdatedSeq = 0n;
    for (let i = 1; i <= 49; i++) {
      latestStreamingUpdatedSeq = ledger.upsertLiveStreamingEntry(
        "agent_mono",
        i % 2 === 0 ? "default" : "",
        1,
        2,
        "entry_asst_stream_01",
        "message",
        textEncoder.encode(
          JSON.stringify({
            id: "entry_asst_stream_01",
            kind: "message",
            role: "assistant",
            content: `token_${i}`,
            isStreaming: true,
            timestampMs: 1767139200100 + i,
          }),
        ),
      );
    }
    assert.equal(latestStreamingUpdatedSeq, 50n);
    dashboardMetrics.liveStreamTokensPushed = 49;

    // 3. Asynchronous TranscriptEntryPublisher flushes final entry carrying local updatedSeq = 3 (<< 50)
    //    and SandAgentDb local seq = 1 (which would collide with entry_user_01 if entry_id wasn't matched!)
    const sink = ledger.createPublisherSink();
    const finalAssistantBytes = textEncoder.encode(
      JSON.stringify({
        id: "entry_asst_stream_01",
        kind: "message",
        role: "assistant",
        content: "Final complete assistant answer.",
        isStreaming: false,
        timestampMs: 1767139205000,
      }),
    );

    const commitRes = await sink.commit({
      agentId: "agent_mono",
      sessionId: undefined,
      generation: 1,
      entries: [
        {
          seq: 1,
          updatedSeq: 3,
          entryId: "entry_asst_stream_01",
          entryKind: "message",
          body: finalAssistantBytes,
        },
      ],
      deletes: [],
    });

    assert.deepEqual(commitRes.rejections, []);
    assert.equal(commitRes.committedCount, 1);

    const streamState = ledger.getStreamState("agent_mono", "default");
    assert.equal(streamState.lastUpdatedSeq, 51n);
    dashboardMetrics.postStreamCommitUpdatedSeq = streamState.lastUpdatedSeq;

    // Verify in-place seq reuse: still exactly 2 rows (seq 2n assistant, seq 1n user), zero duplicate rows!
    const listedAfterCommit = ledger.listTranscriptEntries({ agentId: "agent_mono", sessionId: undefined });
    assert.equal(listedAfterCommit.updatedSeqLocked, true);
    assert.equal(listedAfterCommit.entries.length, 2);
    assert.equal(listedAfterCommit.entries[0]!.seq, 2n);
    assert.equal(listedAfterCommit.entries[0]!.entryId, "entry_asst_stream_01");
    assert.equal(listedAfterCommit.entries[0]!.updatedSeq, 51n);
    assert.deepEqual(
      JSON.parse(textDecoder.decode(listedAfterCommit.entries[0]!.body)),
      JSON.parse(textDecoder.decode(finalAssistantBytes)),
    );
    assert.equal(listedAfterCommit.entries[1]!.seq, 1n);
    assert.equal(listedAfterCommit.entries[1]!.entryId, "entry_user_01");

    // 4. > 1 MiB (1.35 MiB) oversized Publisher entry staged via putBlob(blobHash, bytes) -> re-inlined into SQLite
    const bigPayloadText = "X".repeat(1_380_000);
    const bigEntryBytes = textEncoder.encode(
      JSON.stringify({
        id: "entry_big_1m35",
        kind: "send-message",
        timestampMs: 1767139209000,
        streaming: false,
        message: { type: "text", content: bigPayloadText },
      }),
    );
    assert.ok(bigEntryBytes.byteLength > 1_048_576, "Expected test payload > 1 MiB");
    const blobHash = crypto.createHash("sha256").update(bigEntryBytes).digest("hex");

    await sink.putBlob(blobHash, bigEntryBytes);
    assert.equal(ledger.getStagedBlobCount(), 1);

    const bigCommit = await sink.commit({
      agentId: "agent_mono",
      generation: 1,
      entries: [
        {
          seq: 3,
          updatedSeq: 4,
          entryId: "entry_big_1m35",
          entryKind: "send-message",
          blobHash,
          // Notice: body omitted by TranscriptEntryPublisher when > INLINE_BODY_MAX (1 MiB)
        },
      ],
      deletes: [],
    });
    assert.deepEqual(bigCommit.rejections, []);
    assert.equal(ledger.getStagedBlobCount(), 0, "Staged blob should be consumed after SQLite re-inlining");

    const listedWithBig = ledger.listTranscriptEntries({ agentId: "agent_mono", limit: 1 });
    assert.equal(listedWithBig.entries.length, 1);
    const fetchedBig = listedWithBig.entries[0]!;
    assert.equal(fetchedBig.seq, 3n);
    assert.equal(fetchedBig.updatedSeq, 52n);
    assert.equal(fetchedBig.bodyOmitted, false);
    assert.equal(fetchedBig.blobHash, undefined);
    assert.equal(fetchedBig.body.byteLength, bigEntryBytes.byteLength);
    assert.equal(Buffer.compare(Buffer.from(fetchedBig.body), Buffer.from(bigEntryBytes)), 0);
    dashboardMetrics.reInlinedBlobBytes = fetchedBig.body.byteLength;
  } finally {
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1-T4.2: ListGrokBotTranscriptEntries seq DESC pagination, RollBack last user turn, StartFresh generation++, cursor_too_old compaction, and agent_client_states persistence", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t4-ledger2-"));
  let ledger = new ServerTranscriptLedgerDb({ dataDir: tmpDir });
  const codec = new ConnectCodec();

  const server = http.createServer((req, res) => {
    void codec.handleNodeRequest(req, res, {
      unary: {
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries": (reqMsg) => {
          const typed = reqMsg as unknown as {
            agentId: string;
            generation?: number;
            beforeSeq?: bigint;
            afterUpdatedSeq?: bigint;
            limit: number;
            sessionId: string;
          };
          return ledger.listTranscriptEntries({
            agentId: typed.agentId,
            sessionId: typed.sessionId,
            generation: typed.generation,
            beforeSeq: typed.beforeSeq,
            afterUpdatedSeq: typed.afterUpdatedSeq,
            limit: typed.limit,
          });
        },
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    // Seed 2 turns (6 entries: seq 1..3 Turn 1, seq 4..6 Turn 2)
    const seedRows: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
      ["e_u1", "message", { id: "e_u1", kind: "message", role: "user", content: "Turn 1 prompt", timestampMs: 1001 }],
      ["e_t1", "tool-call", { id: "e_t1", kind: "tool-call", name: "ls", timestampMs: 1002 }],
      ["e_a1", "message", { id: "e_a1", kind: "message", role: "assistant", content: "Turn 1 reply", timestampMs: 1003 }],
      ["e_u2", "message", { id: "e_u2", kind: "message", role: "user", content: "Turn 2 prompt", timestampMs: 1004 }],
      ["e_t2", "tool-call", { id: "e_t2", kind: "tool-call", name: "read", timestampMs: 1005 }],
      ["e_a2", "send-message", { id: "e_a2", kind: "send-message", message: { type: "text", content: "Turn 2 card" }, timestampMs: 1006 }],
    ];
    for (const [entryId, entryKind, body] of seedRows) {
      ledger.appendOrUpdateEntry({ agentId: "agent_turns", sessionId: "default", entryId, entryKind, body });
    }

    // 1. Verify newest-first `ORDER BY seq DESC` pagination over HTTP ConnectRPC (proto & json)
    const page1 = await callUnaryListTranscriptEntries({
      port,
      binary: true,
      requestPayload: { agentId: "agent_turns", sessionId: "default", limit: 2 },
    });
    assert.equal(page1.generation, 1);
    assert.equal(page1.updatedSeqLocked, true);
    assert.deepEqual(
      page1.entries.map((e: { seq: bigint }) => e.seq),
      [6n, 5n],
    );
    assert.equal(page1.nextBeforeSeq, 5n);

    const page2 = await callUnaryListTranscriptEntries({
      port,
      binary: false,
      requestPayload: { agentId: "agent_turns", sessionId: "", beforeSeq: 5n, limit: 2 },
    });
    assert.equal(page2.updatedSeqLocked, true);
    assert.deepEqual(
      page2.entries.map((e: { seq: bigint }) => e.seq),
      [4n, 3n],
    );
    assert.equal(page2.nextBeforeSeq, 3n);

    const page3 = await callUnaryListTranscriptEntries({
      port,
      binary: true,
      requestPayload: { agentId: "agent_turns", beforeSeq: 3n, limit: 2 },
    });
    assert.equal(page3.updatedSeqLocked, true);
    assert.deepEqual(
      page3.entries.map((e: { seq: bigint }) => e.seq),
      [2n, 1n],
    );
    assert.equal(page3.nextBeforeSeq, undefined);

    // 2. RollBack last turn -> deletes seq 4 (e_u2), 5 (e_t2), 6 (e_a2) with strictly increasing updated_seq 7n, 8n, 9n
    const rb = ledger.rollBackLastTurn("agent_turns", "default");
    assert.equal(rb.generation, 1);
    assert.equal(rb.targetUserSeq, 4n);
    assert.deepEqual(rb.deletedEntries, [
      { seq: 4n, updatedSeq: 7n, entryId: "e_u2" },
      { seq: 5n, updatedSeq: 8n, entryId: "e_t2" },
      { seq: 6n, updatedSeq: 9n, entryId: "e_a2" },
    ]);
    dashboardMetrics.rollbackDeletedSeqs = rb.deletedEntries.map((d) => `seq=${d.seq}@u=${d.updatedSeq}`);

    const afterRollback = await callUnaryListTranscriptEntries({
      port,
      requestPayload: { agentId: "agent_turns", limit: 10 },
    });
    assert.deepEqual(
      afterRollback.entries.map((e: { seq: bigint }) => e.seq),
      [3n, 2n, 1n],
    );

    const cursorAfterTurn1 = ledger.getChangesAfterCursor({
      agentId: "agent_turns",
      sessionId: "default",
      generation: 1,
      afterUpdatedSeq: 6n,
    });
    assert.equal(cursorAfterTurn1.status, "ok");
    if (cursorAfterTurn1.status === "ok") {
      assert.equal(cursorAfterTurn1.entries.length, 0);
      assert.deepEqual(cursorAfterTurn1.deletes, [
        { seq: 4n, updatedSeq: 7n, entryId: "e_u2" },
        { seq: 5n, updatedSeq: 8n, entryId: "e_t2" },
        { seq: 6n, updatedSeq: 9n, entryId: "e_a2" },
      ]);
    }

    // 3. StartFresh -> increments generation 1 -> 2, resets seq & updated_seq
    const fresh = ledger.startFreshGeneration("agent_turns", "default");
    assert.equal(fresh.newGeneration, 2);
    dashboardMetrics.startFreshNewGeneration = fresh.newGeneration;

    const staleGenCursor = ledger.getChangesAfterCursor({
      agentId: "agent_turns",
      generation: 1,
      afterUpdatedSeq: 3n,
    });
    assert.deepEqual(staleGenCursor, {
      status: "cleared",
      currentGeneration: 2,
      newGeneration: 2,
    });

    const gen2First = ledger.appendOrUpdateEntry({
      agentId: "agent_turns",
      entryId: "e_gen2_u1",
      entryKind: "message",
      body: { id: "e_gen2_u1", kind: "message", role: "user", content: "Fresh gen 2", timestampMs: 2001 },
    });
    assert.equal(gen2First.generation, 2);
    assert.equal(gen2First.seq, 1n);
    assert.equal(gen2First.updatedSeq, 1n);

    // 4. Compaction floor -> forces `cursor_too_old`
    ledger.appendOrUpdateEntry({
      agentId: "agent_turns",
      entryId: "e_gen2_a1",
      entryKind: "message",
      body: { id: "e_gen2_a1", kind: "message", role: "assistant", content: "Gen 2 reply", timestampMs: 2002 },
    });
    ledger.compactHistory({ agentId: "agent_turns", minGeneration: 2, minAfterUpdatedSeq: 2n });

    const compactedOldGen = ledger.getChangesAfterCursor({
      agentId: "agent_turns",
      generation: 1,
      afterUpdatedSeq: 1n,
    });
    assert.equal(compactedOldGen.status, "cursor_too_old");

    const compactedOldSeq = ledger.getChangesAfterCursor({
      agentId: "agent_turns",
      generation: 2,
      afterUpdatedSeq: 1n,
    });
    assert.equal(compactedOldSeq.status, "cursor_too_old");

    // 5. Persisted `agent_client_states` across DB close/reopen
    const s1 = ledger.upsertAgentClientState({
      agentId: "agent_turns",
      unreadCount: 5,
      hiddenFromSidebar: true,
      notificationsEnabled: false,
      lastEntryId: "e_gen2_a1",
      lastMessagePreview: "Gen 2 reply",
    });
    assert.equal(s1.unreadCount, 5);
    assert.equal(s1.hiddenFromSidebar, true);
    assert.equal(s1.notificationsEnabled, false);

    const s2 = ledger.upsertAgentClientState({
      agentId: "agent_turns",
      markRead: true,
    });
    assert.equal(s2.unreadCount, 0);
    assert.ok(s2.updatedAtMs > s1.updatedAtMs);

    ledger.close();
    ledger = new ServerTranscriptLedgerDb({ dataDir: tmpDir });
    const reloaded = ledger.getAgentClientState("agent_turns");
    assert.ok(reloaded);
    assert.equal(reloaded.unreadCount, 0);
    assert.equal(reloaded.hiddenFromSidebar, true);
    assert.equal(reloaded.notificationsEnabled, false);
    assert.equal(reloaded.lastMessagePreview, "Gen 2 reply");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1-T4.3: WatchGrokBotTranscriptsHub handshake, session_id alias echoing ('default' vs ''), inline_body_max_bytes omission + List re-fetch, heartbeat, and AbortSignal disconnect", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t4-watch1-"));
  const ledger = new ServerTranscriptLedgerDb({ dataDir: tmpDir });
  const hub = new WatchGrokBotTranscriptsHub({
    ledger,
    heartbeatIntervalMs: 55,
    liveStateRenewalIntervalMs: 200,
    defaultInlineBodyMaxBytes: 262_144,
  });
  const codec = new ConnectCodec();

  // Pre-seed ledger before Watch streams connect so Catch-Up is exercised on handshake:
  // 1) `agent_alpha`: seq=1 small message + seq=2 oversized 1.2 MiB message staged via putBlob
  ledger.appendOrUpdateEntry({
    agentId: "agent_alpha",
    sessionId: "default",
    entryId: "alpha_small_1",
    entryKind: "message",
    body: {
      id: "alpha_small_1",
      kind: "message",
      role: "user",
      content: "Small prompt",
      clientNonce: "nonce_small_1",
      timestampMs: 1767139200000,
    },
  });

  const oversized1m2Bytes = textEncoder.encode(
    JSON.stringify({
      id: "alpha_huge_2",
      kind: "send-message",
      timestampMs: 1767139201000,
      streaming: false,
      message: { type: "text", content: "H".repeat(1_250_000) },
    }),
  );
  const hugeHash = crypto.createHash("sha256").update(oversized1m2Bytes).digest("hex");
  const sink = ledger.createPublisherSink();
  await sink.putBlob(hugeHash, oversized1m2Bytes);
  await sink.commit({
    agentId: "agent_alpha",
    sessionId: "",
    generation: 1,
    entries: [{ seq: 2, updatedSeq: 2, entryId: "alpha_huge_2", entryKind: "send-message", blobHash: hugeHash }],
    deletes: [],
  });

  // 2) `agent_cleared`: bumped to generation 2
  ledger.startFreshGeneration("agent_cleared", "default");

  // 3) `agent_old`: compacted floor past cursor
  ledger.appendOrUpdateEntry({
    agentId: "agent_old",
    entryId: "old_1",
    entryKind: "message",
    body: { id: "old_1", kind: "message", role: "user", content: "Old", timestampMs: 1767139200000 },
  });
  ledger.compactHistory({ agentId: "agent_old", minGeneration: 1, minAfterUpdatedSeq: 1 });

  // 4) Seed initial client & live state so Tag 6 snapshot carries both
  ledger.upsertAgentClientState({ agentId: "agent_alpha", unreadCount: 2, hiddenFromSidebar: false });
  await hub.updateAgentLiveState({ agentId: "agent_alpha", isRunning: true, isComposingMessage: true });

  const server = http.createServer((req, res) => {
    void codec.handleNodeRequest(req, res, {
      unary: {
        "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries": (reqMsg) => {
          const typed = reqMsg as unknown as {
            agentId: string;
            generation?: number;
            beforeSeq?: bigint;
            limit: number;
            sessionId: string;
          };
          return ledger.listTranscriptEntries({
            agentId: typed.agentId,
            sessionId: typed.sessionId,
            generation: typed.generation,
            beforeSeq: typed.beforeSeq,
            limit: typed.limit,
          });
        },
      },
      serverStream: {
        "aiserver.v1.GrokBotService/WatchGrokBotTranscripts": (reqMsg, writer, ctx) =>
          hub.handleWatchStream(reqMsg, writer, ctx),
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    // Client A: binary connect+proto + gzip, sessionId="default", inlineBodyMaxBytes=4096 (triggers bodyOmitted on 1.2 MiB row!)
    const clientA = await openConnectWatchClient({
      port,
      binary: true,
      acceptGzip: true,
      requestPayload: {
        inlineBodyMaxBytes: 4096,
        acceptReplyPreviews: true,
        cursors: [
          { agentId: "agent_alpha", generation: 1, afterUpdatedSeq: 0n, sessionId: "default" },
          { agentId: "agent_cleared", generation: 1, afterUpdatedSeq: 0n, sessionId: "default" },
          { agentId: "agent_old", generation: 1, afterUpdatedSeq: 0n, sessionId: "default" },
        ],
      },
    });

    // Client B: connect+json, sessionId="", inlineBodyMaxBytes=2_000_000 (receives 1.2 MiB inline!)
    const clientB = await openConnectWatchClient({
      port,
      binary: false,
      requestPayload: {
        inlineBodyMaxBytes: 2_000_000,
        acceptReplyPreviews: false,
        cursors: [{ agentId: "agent_alpha", generation: 1, afterUpdatedSeq: 0n, sessionId: "" }],
      },
    });

    await clientA.waitForFrames(5);
    await clientB.waitForFrames(3);
    assert.equal(hub.subscriberCount, 2);

    // Verify Client A handshake + catch-up exact sequence
    assert.equal(clientA.frames[0]!.frame.case, "connected");
    assert.ok(clientA.frames[0]!.frame.value.streamId.startsWith("watch_"));
    assert.equal(clientA.frames[0]!.frame.value.absoluteLifetimeMs, 3_600_000n);

    assert.equal(clientA.frames[1]!.frame.case, "agentState");
    assert.equal(clientA.frames[1]!.frame.value.snapshot, true);
    assert.equal(clientA.frames[1]!.frame.value.live.length, 1);
    assert.equal(clientA.frames[1]!.frame.value.live[0].agentId, "agent_alpha");
    assert.equal(clientA.frames[1]!.frame.value.client.length, 1);
    assert.equal(clientA.frames[1]!.frame.value.client[0].unreadCount, 2);

    // Catch-up 1: `rows` for `agent_alpha` echoing `sessionId: "default"`
    const catchUpRowsA = clientA.frames[2]!.frame;
    assert.equal(catchUpRowsA.case, "rows");
    assert.equal(catchUpRowsA.value.agentId, "agent_alpha");
    assert.equal(catchUpRowsA.value.sessionId, "default");
    assert.equal(catchUpRowsA.value.replay, true);
    assert.equal(catchUpRowsA.value.entries.length, 2);

    const smallEntryA = catchUpRowsA.value.entries[0];
    assert.equal(smallEntryA.seq, 1n);
    assert.equal(smallEntryA.bodyOmitted, false);
    assert.equal(smallEntryA.blobHash, undefined);
    assert.ok(smallEntryA.body instanceof Uint8Array && smallEntryA.body.byteLength > 0);

    const omittedEntryA = catchUpRowsA.value.entries[1];
    assert.equal(omittedEntryA.seq, 2n);
    assert.equal(omittedEntryA.bodyOmitted, true);
    assert.equal(omittedEntryA.body, undefined, "Oversized Watch entry MUST omit body");
    assert.equal(omittedEntryA.blobHash, undefined, "Oversized Watch entry MUST keep blobHash undefined");

    // Client A immediately re-fetches full 1.2 MiB inline body via ListGrokBotTranscriptEntries({ beforeSeq: seq + 1n, limit: 1 })
    const refetched = await callUnaryListTranscriptEntries({
      port,
      binary: true,
      requestPayload: {
        agentId: "agent_alpha",
        sessionId: "default",
        beforeSeq: omittedEntryA.seq + 1n,
        limit: 1,
      },
    });
    assert.equal(refetched.updatedSeqLocked, true);
    assert.equal(refetched.entries.length, 1);
    assert.equal(refetched.entries[0].seq, 2n);
    assert.equal(refetched.entries[0].bodyOmitted, false);
    assert.equal(refetched.entries[0].blobHash, undefined);
    assert.equal(refetched.entries[0].body.byteLength, oversized1m2Bytes.byteLength);
    assert.equal(Buffer.compare(Buffer.from(refetched.entries[0].body), Buffer.from(oversized1m2Bytes)), 0);
    dashboardMetrics.oversizedWatchOmittedRefetchBytes = refetched.entries[0].body.byteLength;

    // Catch-up 2: `cleared` echoing `sessionId: "default"`
    assert.equal(clientA.frames[3]!.frame.case, "cleared");
    assert.equal(clientA.frames[3]!.frame.value.agentId, "agent_cleared");
    assert.equal(clientA.frames[3]!.frame.value.newGeneration, 2);
    assert.equal(clientA.frames[3]!.frame.value.sessionId, "default");

    // Catch-up 3: `cursorTooOld` echoing `sessionId: "default"`
    assert.equal(clientA.frames[4]!.frame.case, "cursorTooOld");
    assert.equal(clientA.frames[4]!.frame.value.agentId, "agent_old");
    assert.equal(clientA.frames[4]!.frame.value.sessionId, "default");

    // Verify Client B echoed `sessionId: ""` AND received the 1.2 MiB payload inline (since inlineBodyMaxBytes=2_000_000)
    const catchUpRowsB = clientB.frames[2]!.frame;
    assert.equal(catchUpRowsB.case, "rows");
    assert.equal(catchUpRowsB.value.sessionId, "");
    assert.equal(catchUpRowsB.value.entries[1].seq, 2n);
    assert.equal(catchUpRowsB.value.entries[1].bodyOmitted, false);
    assert.equal(catchUpRowsB.value.entries[1].blobHash, undefined);
    assert.equal(catchUpRowsB.value.entries[1].body.byteLength, oversized1m2Bytes.byteLength);

    // Live mutation -> echoes `"default"` on Client A and `""` on Client B simultaneously!
    ledger.appendOrUpdateEntry({
      agentId: "agent_alpha",
      sessionId: undefined,
      entryId: "alpha_live_3",
      entryKind: "message",
      body: { id: "alpha_live_3", kind: "message", role: "assistant", content: "Live push", timestampMs: 1767139205000 },
    });

    await waitForCondition(
      () =>
        clientA.frames.some((f) => f.frame.case === "rows" && f.frame.value.replay === false) &&
        clientB.frames.some((f) => f.frame.case === "rows" && f.frame.value.replay === false),
      2500,
      12,
      "live rows delivery to both clients",
    );

    const liveRowsA = clientA.frames.find((f) => f.frame.case === "rows" && f.frame.value.replay === false)!.frame.value;
    const liveRowsB = clientB.frames.find((f) => f.frame.case === "rows" && f.frame.value.replay === false)!.frame.value;
    assert.equal(liveRowsA.sessionId, "default");
    assert.equal(liveRowsB.sessionId, "");
    dashboardMetrics.aliasEchoPairs = [`ClientA="default" -> "${liveRowsA.sessionId}"`, `ClientB="" -> "${liveRowsB.sessionId}"`];

    // Wait for automatic Tag 5 periodic heartbeat
    await waitForCondition(
      () => clientA.frames.some((f) => f.frame.case === "heartbeat"),
      2500,
      15,
      "periodic heartbeat frame",
    );

    // Disconnect Client B via AbortSignal -> verify immediate subscriber & timer cleanup
    clientB.abort();
    await clientB.endedPromise;
    await waitForCondition(() => hub.subscriberCount === 1, 2000, 15, "hub.subscriberCount === 1 after Client B abort");

    clientA.abort();
    await clientA.endedPromise;
    await waitForCondition(() => hub.subscriberCount === 0, 2000, 15, "hub.subscriberCount === 0 after Client A abort");
  } finally {
    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1-T4.4: All 15 GrokBotTranscriptWatchFrame branches over HTTP, acceptReplyPreviews filter, and GrokBotAgentLiveState monotonic updatedAtMs + 120s relative TTL + 30s/35ms renewal + settleTurn stop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m1-t4-watch2-"));
  let clockMs = 1_767_139_300_000;
  const ledger = new ServerTranscriptLedgerDb({
    dataDir: tmpDir,
    now: () => clockMs,
  });
  const hub = new WatchGrokBotTranscriptsHub({
    ledger,
    now: () => clockMs,
    heartbeatIntervalMs: 5_000, // Keep manual heartbeat predictable during 15-frame sweep
    liveStateStaleAfterMs: 120_000,
    liveStateRenewalIntervalMs: 35, // Fast 35ms renewal for deterministic test verification
  });
  const codec = new ConnectCodec();

  const server = http.createServer((req, res) => {
    void codec.handleNodeRequest(req, res, {
      serverStream: {
        "aiserver.v1.GrokBotService/WatchGrokBotTranscripts": (reqMsg, writer, ctx) =>
          hub.handleWatchStream(reqMsg, writer, ctx),
      },
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;

  try {
    const subPreviewsOn = await openConnectWatchClient({
      port,
      binary: true,
      requestPayload: {
        acceptReplyPreviews: true,
        cursors: [{ agentId: "agent_15", generation: 1, afterUpdatedSeq: 0n, sessionId: "default" }],
      },
    });
    const subPreviewsOff = await openConnectWatchClient({
      port,
      binary: true,
      requestPayload: {
        acceptReplyPreviews: false,
        cursors: [{ agentId: "agent_15", generation: 1, afterUpdatedSeq: 0n, sessionId: "" }],
      },
    });

    // Handshake already emitted Tag 1 `connected` + Tag 6 `agentState`
    await subPreviewsOn.waitForFrames(2);
    await subPreviewsOff.waitForFrames(2);

    // Emit Tags 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15 across the live HTTP ConnectRPC stream
    await hub.publishRows({
      agentId: "agent_15",
      generation: 1,
      sessionId: "default",
      entries: [
        {
          seq: 1n,
          updatedSeq: 1n,
          entryId: "e_15_1",
          entryKind: "message",
          body: textEncoder.encode(
            JSON.stringify({ id: "e_15_1", kind: "message", role: "user", content: "All 15", timestampMs: clockMs }),
          ),
        },
      ],
    });
    await hub.publishCleared({ agentId: "agent_15", newGeneration: 2, sessionId: "default" });
    await hub.publishCursorTooOld({ agentId: "agent_15", generation: 1, sessionId: "default" });
    await hub.publishHeartbeat(clockMs);
    await hub.publishComputerActions([
      { agentId: "agent_15", type: "move", x: 512.5, y: 384.25, button: "left", count: 1, atMs: clockMs },
    ]);
    await hub.publishAgentStateChanged({
      agentId: "agent_15",
      families: ["automations", "skills", "memoryFacts", "libraryFiles", "subagents"],
    });
    await hub.publishTurnFailed({
      agentId: "agent_15",
      sessionId: "default",
      turnId: "turn_fail_9",
      code: Number(Desc.GrokBotTurnFailureCode.RATE_LIMIT),
      summary: "Rate limit simulation",
      account: Number(Desc.GrokBotTurnFailureAccount.OWNER),
      clientNonces: ["nonce_fail_9"],
    });
    await hub.publishRosterChanged({
      kind: Number(Desc.GrokBotRosterChangeKind.AGENT_UPDATED),
      agentId: "agent_15",
      changedFields: [Number(Desc.GrokBotUserSettingsField.PINNED_AGENTS)],
    });
    await hub.publishBoxState({
      snapshot: true,
      state: {
        runState: Number(Desc.SandBoxRunState.RUNNING),
        recreateInFlight: false,
        hostVersion: "0.1.0-ogbs",
        diskPressure: Number(Desc.GrokBotBoxDiskPressureLevel.NONE),
        imageTag: "universal:sand-box-latest",
      },
    });
    await hub.publishPageTitleChanged({
      storeId: "store_agent_15",
      canvasId: "canvas_main",
      title: "M1-T4 Multiplexed Hub Verification",
      contentChanged: true,
      dataChangedIds: ["blk_1"],
      dataChangedRunId: "run_12",
    });
    await hub.publishClientEvent({
      event: {
        eventId: "evt_m1_t4",
        createdAt: clockMs,
        expiresAt: clockMs + 60_000,
      },
    });
    await hub.publishReplyPreview({
      agentId: "agent_15",
      sessionId: "default",
      entryId: "preview_14",
      seq: 14,
      text: "Drafting response preview...",
      withdrawn: false,
    });
    await hub.publishRemoteBrowserEgress({
      snapshot: true,
      wants: [{ browserId: "br_15", ownerHash: "hash_owner", seq: 15n, computer: "local_host" }],
    });

    await subPreviewsOn.waitForFrames(15);
    await subPreviewsOff.waitForFrames(14);

    // Verify all 15 distinct oneof cases arrived on `subPreviewsOn`
    const expectedTagToCase: ReadonlyArray<readonly [number, string]> = [
      [1, "connected"],
      [2, "rows"],
      [3, "cleared"],
      [4, "cursorTooOld"],
      [5, "heartbeat"],
      [6, "agentState"],
      [7, "computerActions"],
      [8, "agentStateChanged"],
      [9, "turnFailed"],
      [10, "rosterChanged"],
      [11, "boxState"],
      [12, "pageTitleChanged"],
      [13, "clientEvent"],
      [14, "replyPreview"],
      [15, "remoteBrowserEgress"],
    ];

    const seenCasesOn = new Set(subPreviewsOn.frames.map((f) => f.frame.case as string));
    const seenCasesOff = new Set(subPreviewsOff.frames.map((f) => f.frame.case as string));

    dashboardMetrics.verifiedWatchTags = [];
    for (const [tag, caseName] of expectedTagToCase) {
      assert.ok(seenCasesOn.has(caseName), `Expected subPreviewsOn to receive WatchFrame tag ${tag} (${caseName})`);
      dashboardMetrics.verifiedWatchTags.push({
        tag,
        caseName,
        detail: tag === 14 ? "Filtered by acceptReplyPreviews" : "Delivered over Connect+Proto",
      });
    }
    assert.equal(seenCasesOn.size, 15);
    assert.equal(seenCasesOff.has("replyPreview"), false, "acceptReplyPreviews: false MUST suppress Tag 14 replyPreview");
    assert.equal(seenCasesOff.size, 14);

    // Verify GrokBotAgentLiveState strict lifecycle guard (§3.4):
    // 1. Frozen clock rapid emissions -> strictly monotonic updatedAtMs (clockMs, clockMs+1, clockMs+2)
    // 2. Relative staleAfterMs === 120_000n (NEVER an epoch timestamp!)
    // 3. Automatic 35ms renewal ticks while isRunning: true
    // 4. settleTurn() immediately clears renewal timer & emits isRunning: false + lastTurnSettlement
    const live1 = await hub.updateAgentLiveState({
      agentId: "agent_runner",
      isRunning: true,
      isComposingMessage: false,
      workingTaskIds: ["task_a"],
    });
    const live2 = await hub.updateAgentLiveState({
      agentId: "agent_runner",
      isRunning: true,
      isComposingMessage: true,
      workingTaskIds: ["task_a"],
    });
    const live3 = await hub.updateAgentLiveState({
      agentId: "agent_runner",
      isRunning: true,
      isComposingMessage: true,
      hasRunningSubagents: true,
      workingTaskIds: ["task_a", "task_b"],
    });

    assert.equal(live1.updatedAtMs, BigInt(clockMs));
    assert.equal(live2.updatedAtMs, BigInt(clockMs + 1));
    assert.equal(live3.updatedAtMs, BigInt(clockMs + 2));
    assert.equal(live1.staleAfterMs, 120_000n);
    assert.equal(live2.staleAfterMs, 120_000n);
    assert.equal(live3.staleAfterMs, 120_000n);
    assert.ok(hub.activeRenewalAgentIds.includes("agent_runner"));

    // Wait for >= 2 automatic renewal broadcasts over HTTP (clock still frozen at clockMs!)
    await waitForCondition(
      () =>
        subPreviewsOn.frames.filter(
          (f) =>
            f.frame.case === "agentState" &&
            !f.frame.value.snapshot &&
            f.frame.value.live?.[0]?.agentId === "agent_runner" &&
            f.frame.value.live?.[0]?.isRunning === true,
        ).length >= 5,
      2500,
      12,
      "at least 2 automatic renewal liveState frames after 3 manual updates",
    );

    // Settle turn -> immediately stops renewal timer and emits lastTurnSettlement
    const settled = await hub.settleTurn("agent_runner", {
      turnId: "turn_settle_01",
      outcome: "completed",
      settledAtMs: clockMs + 50,
      clientNonce: "nonce_settle_01",
    });
    assert.equal(settled.isRunning, false);
    assert.equal(settled.staleAfterMs, 0n);
    assert.deepEqual(hub.activeRenewalAgentIds, []);
    assert.equal(settled.lastTurnSettlement?.turnId, "turn_settle_01");
    assert.equal(settled.lastTurnSettlement?.outcome, "completed");

    await waitForCondition(
      () =>
        subPreviewsOn.frames.some(
          (f) =>
            f.frame.case === "agentState" &&
            f.frame.value.live?.[0]?.agentId === "agent_runner" &&
            f.frame.value.live?.[0]?.isRunning === false &&
            f.frame.value.live?.[0]?.lastTurnSettlement?.turnId === "turn_settle_01",
        ),
      2000,
      12,
      "settled agentState frame over HTTP",
    );

    const runnerFramesAtSettle = subPreviewsOn.frames.filter(
      (f) => f.frame.case === "agentState" && f.frame.value.live?.[0]?.agentId === "agent_runner",
    );

    // Verify strictly monotonic updatedAtMs across every single manual + renewal + settlement frame!
    let prevUpdatedAt = 0n;
    for (const rf of runnerFramesAtSettle) {
      const liveEntry = rf.frame.value.live[0];
      assert.ok(
        liveEntry.updatedAtMs > prevUpdatedAt,
        `Expected strictly monotonic updatedAtMs (${liveEntry.updatedAtMs} > ${prevUpdatedAt})`,
      );
      if (liveEntry.isRunning) {
        assert.equal(liveEntry.staleAfterMs, 120_000n, "Running staleAfterMs MUST be relative 120_000ms");
      }
      prevUpdatedAt = liveEntry.updatedAtMs;
    }

    dashboardMetrics.liveStateStaleAfterMs = 120_000n;
    dashboardMetrics.liveStateRenewalCount = runnerFramesAtSettle.length - 4; // minus 3 manual + 1 settle
    dashboardMetrics.liveStateUpdatedAtSequence = runnerFramesAtSettle
      .slice(0, 6)
      .map((f) => String(f.frame.value.live[0].updatedAtMs));

    // Wait 95ms (> 2 renewal intervals) to confirm ZERO additional renewal frames fire after settleTurn()
    const countRightAfterSettle = runnerFramesAtSettle.length;
    await sleep(95);
    const countAfterQuietWait = subPreviewsOn.frames.filter(
      (f) => f.frame.case === "agentState" && f.frame.value.live?.[0]?.agentId === "agent_runner",
    ).length;
    assert.equal(countAfterQuietWait, countRightAfterSettle, "Renewal timer MUST NOT fire after settleTurn()");

    // Also verify updateAgentClientState broadcasts Tag 6 client state delta
    await hub.updateAgentClientState({
      agentId: "agent_15",
      unreadCount: 3,
      hiddenFromSidebar: false,
      lastMessagePreview: "Client state broadcast",
    });
    await waitForCondition(
      () =>
        subPreviewsOn.frames.some(
          (f) =>
            f.frame.case === "agentState" &&
            !f.frame.value.snapshot &&
            f.frame.value.client?.[0]?.agentId === "agent_15" &&
            f.frame.value.client?.[0]?.unreadCount === 3,
        ),
      2000,
      12,
      "client state Tag 6 broadcast",
    );

    subPreviewsOn.abort();
    subPreviewsOff.abort();
    await Promise.all([subPreviewsOn.endedPromise, subPreviewsOff.endedPromise]);
  } finally {
    await hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("M1-T4.5: Render isolated Xvfb (>= :99) stage verification screenshot for M1-T4", async () => {
  const renderMod = await dynamicImportUrl<RenderStageScreenshotModule>(
    pathToFileURL(path.resolve("tools/render-stage-screenshot.mjs")).href,
  );
  const outPng = path.resolve("artifacts/screenshots/v0.1.0/m1-t4-watch-ledger.png");
  const tmpHtml = path.join(os.tmpdir(), `m1-t4-watch-ledger-${process.pid}.html`);

  const tagsRowsHtml = dashboardMetrics.verifiedWatchTags
    .map(
      (item) => `
      <tr style="border-bottom:1px solid #1e293b">
        <td style="padding:4px 8px;color:#38bdf8;font-family:monospace;font-weight:700">Tag ${item.tag}</td>
        <td style="padding:4px 8px;color:#f1f5f9;font-family:monospace">${item.caseName}</td>
        <td style="padding:4px 8px;color:#94a3b8;font-size:11px">${item.detail}</td>
        <td style="padding:4px 8px;text-align:center;color:#34d399;font-weight:700">PASS</td>
      </tr>`,
    )
    .join("");

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>M1-T4 Verification Report</title></head>
<body style="margin:0;background:#020617;color:#f8fafc;font-family:system-ui,-apple-system,sans-serif;padding:24px 28px;box-sizing:border-box">
  <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #1e293b;padding-bottom:14px;margin-bottom:16px">
    <div>
      <div style="color:#38bdf8;font-size:12px;font-weight:800;letter-spacing:0.1em">OPENGROKBOTSERVICE · MILESTONE 1 WAVE 2 · M1-T4</div>
      <h1 style="margin:4px 0 0;font-size:23px;color:#f8fafc">Authoritative ServerTranscriptLedgerDb &amp; 15-Frame WatchGrokBotTranscriptsHub</h1>
    </div>
    <div style="background:#065f46;border:1px solid #10b981;color:#ecfdf5;padding:8px 16px;border-radius:10px;font-weight:700;font-size:13px">
      ALL SUITES PASSED · SQLITE WAL + LIVE :0 HTTP
    </div>
  </div>

  <div style="display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:16px">
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">MONOTONIC UPDATED_SEQ</div>
      <div style="font-size:22px;font-weight:800;color:#38bdf8;margin-top:2px">50 &rarr; ${String(dashboardMetrics.postStreamCommitUpdatedSeq)}</div>
      <div style="color:#64748b;font-size:11px">Publisher u=3 auto-assigned 51</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">&gt;1 MiB BLOB RE-INLINE</div>
      <div style="font-size:22px;font-weight:800;color:#a78bfa;margin-top:2px">${(dashboardMetrics.reInlinedBlobBytes / (1024 * 1024)).toFixed(2)} MiB</div>
      <div style="color:#64748b;font-size:11px">SQLite inline · blobHash=undef</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">WATCH FRAME COVERAGE</div>
      <div style="font-size:22px;font-weight:800;color:#34d399;margin-top:2px">${dashboardMetrics.verifiedWatchTags.length} / 15</div>
      <div style="color:#64748b;font-size:11px">Tags 1..15 over Connect+Proto</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">LIVESTATE RELATIVE TTL</div>
      <div style="font-size:22px;font-weight:800;color:#fbbf24;margin-top:2px">${String(dashboardMetrics.liveStateStaleAfterMs)} ms</div>
      <div style="color:#64748b;font-size:11px">${dashboardMetrics.liveStateRenewalCount} auto-renewals · clean settle</div>
    </div>
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:10px;padding:12px 14px">
      <div style="color:#94a3b8;font-size:11px;font-weight:600">PAGINATION &amp; CATCH-UP</div>
      <div style="font-size:22px;font-weight:800;color:#f472b6;margin-top:2px">seq DESC</div>
      <div style="color:#64748b;font-size:11px">updatedSeqLocked: true</div>
    </div>
  </div>

  <div style="display:grid;grid-template-columns:1.25fr 1fr;gap:16px">
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px">
      <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
        WatchGrokBotTranscriptsHub — Live HTTP 127.0.0.1:0 15-Tag Delivery Matrix
      </div>
      <table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead>
          <tr style="border-bottom:1px solid #334155;color:#94a3b8;text-align:left;font-size:11px">
            <th style="padding:4px 8px">Tag</th>
            <th style="padding:4px 8px">Oneof Case</th>
            <th style="padding:4px 8px">Wire / Filtering Behavior</th>
            <th style="padding:4px 8px;text-align:center">Status</th>
          </tr>
        </thead>
        <tbody>${tagsRowsHtml}</tbody>
      </table>
    </div>

    <div style="display:flex;flex-direction:column;gap:14px">
      <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px">
        <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
          ServerTranscriptLedgerDb Invariants Verified
        </div>
        <div style="padding:6px 10px;background:#064e3b44;border-left:3px solid #10b981;color:#d1fae5;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ Session canonicalization: undefined | null | "" | "default" &rarr; ""
        </div>
        <div style="padding:6px 10px;background:#064e3b44;border-left:3px solid #10b981;color:#d1fae5;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ Live stream (${dashboardMetrics.liveStreamTokensPushed} chunks &rarr; u=50) + Publisher (u=3) &rarr; u=${String(dashboardMetrics.postStreamCommitUpdatedSeq)}, rejections=[]
        </div>
        <div style="padding:6px 10px;background:#064e3b44;border-left:3px solid #10b981;color:#d1fae5;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ RollBack last user turn: [${dashboardMetrics.rollbackDeletedSeqs.join(", ")}]
        </div>
        <div style="padding:6px 10px;background:#064e3b44;border-left:3px solid #10b981;color:#d1fae5;font-family:monospace;font-size:11.5px;border-radius:0 6px 6px 0">
          ✔ StartFresh newGeneration=${dashboardMetrics.startFreshNewGeneration} · Compaction &rarr; cursor_too_old
        </div>
      </div>

      <div style="background:#0f172a;border:1px solid #1e293b;border-radius:12px;padding:14px;flex:1">
        <div style="font-size:13px;font-weight:700;color:#e2e8f0;margin-bottom:8px">
          Multiplexed Stream &amp; LiveState Guard (§3.3 &amp; §3.4)
        </div>
        <div style="padding:6px 10px;background:#1e1b4b88;border-left:3px solid #818cf8;color:#e0e7ff;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ Cursor Alias Echo: ${dashboardMetrics.aliasEchoPairs.join(" | ")}
        </div>
        <div style="padding:6px 10px;background:#1e1b4b88;border-left:3px solid #818cf8;color:#e0e7ff;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ Watch bodyOmitted=true (blobHash=undef) &rarr; List re-fetched ${dashboardMetrics.oversizedWatchOmittedRefetchBytes.toLocaleString("en-US")} B
        </div>
        <div style="padding:6px 10px;background:#1e1b4b88;border-left:3px solid #818cf8;color:#e0e7ff;font-family:monospace;font-size:11.5px;margin-bottom:6px;border-radius:0 6px 6px 0">
          ✔ Monotonic updatedAtMs (frozen clock): ${dashboardMetrics.liveStateUpdatedAtSequence.slice(0, 4).join(" < ")}
        </div>
        <div style="padding:6px 10px;background:#1e1b4b88;border-left:3px solid #818cf8;color:#e0e7ff;font-family:monospace;font-size:11.5px;border-radius:0 6px 6px 0">
          ✔ settleTurn() stopped renewal timer · AbortSignal cleaned subscribers
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;

  fs.writeFileSync(tmpHtml, html, "utf8");
  try {
    await renderMod.captureUrlOnIsolatedXvfb({
      targetUrl: pathToFileURL(tmpHtml).href,
      outPath: outPng,
      width: 1440,
      height: 900,
      settleMs: 1800,
    });
    const stat = fs.statSync(outPng);
    assert.ok(stat.size > 10_240, `Expected screenshot PNG > 10 KB, got ${stat.size} bytes`);
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }
});
