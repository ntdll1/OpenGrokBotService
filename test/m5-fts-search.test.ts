/// <reference types="node" />
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { HttpEdgeServer } from "../src/ogbs/edge/box-vnc-gateway-proxy.ts";
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  SAND_ATTACHMENT_KINDS,
  SEARCH_TARGET_FILES,
  SEARCH_TARGET_MESSAGES,
  SEARCH_TARGET_UNSPECIFIED,
  registerFtsSearchController,
  type FtsSearchController,
} from "../src/ogbs/edge/fts-search-controller.ts";
import {
  PkceAuthController,
  type AuthenticatedPrincipal,
} from "../src/ogbs/edge/pkce-auth-controller.ts";
import {
  bootOpenGrokBotService,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
import type { OpenAIChatRequestMessage } from "../src/ogbs/inference/openai-chat-prompt-executor.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  ConnectCode,
  ConnectRpcError,
  type ConnectRpcDispatcher,
} from "../src/ogbs/proto/connect-framing.ts";
import { ServerTranscriptLedgerDb } from "../src/ogbs/transcript-watch/server-transcript-ledger-db.ts";
import { findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const WORKTREE_SCREENSHOT_PATH = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-i3-grokbot-117-fts-search.png",
);
const MAIN_REPO_SCREENSHOT_PATH = path.join(
  MAIN_REPO_ROOT,
  "artifacts/screenshots/v0.5.0/m5-i3-grokbot-117-fts-search.png",
);

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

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

/**
 * Emits `asar-1.17`'s exact leading-ellipsis trimmer `oO(snippet)` to verify leading matched tokens
 * are never stripped when `snippet(fts_messages, 0, '', '', '… ', 16)` truncates leading context.
 */
function clientLeadingEllipsisTrim(snippet: string): string {
  const m = /^(?:\u2026|\.{3})(\s*)/u.exec(snippet);
  if (m == null) return snippet;
  const rest = snippet.slice(m[0].length);
  if ((m[1] ?? "").length > 0) return rest;
  const ws = rest.search(/\s/u);
  return ws > 0 ? rest.slice(ws).trimStart() : rest;
}

function mintHs256Jwt(
  jwtSecret: string,
  claims: {
    readonly userId: number;
    readonly sub: string;
    readonly email: string;
    readonly expOffsetSec?: number;
  },
): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url",
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadB64 = Buffer.from(
    JSON.stringify({
      userId: claims.userId,
      sub: claims.sub,
      auth_id: claims.sub,
      email: claims.email,
      iat: nowSec,
      exp: nowSec + (claims.expOffsetSec ?? 3600),
    }),
    "utf8",
  ).toString("base64url");
  const sigB64 = crypto
    .createHmac("sha256", jwtSecret)
    .update(`${headerB64}.${payloadB64}`, "utf8")
    .digest("base64url");
  return `${headerB64}.${payloadB64}.${sigB64}`;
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

async function callSearchConnectProto(
  baseUrl: string,
  reqPayloadObj: Record<string, unknown>,
  token?: string,
): Promise<{ status: number; decoded?: any; errorJson?: any }> {
  const ReqType = lookupMessageType("aiserver.v1.SearchGrokBotTranscriptsRequest")!;
  const ResType = lookupMessageType("aiserver.v1.SearchGrokBotTranscriptsResponse")!;
  const bin = new ReqType(reqPayloadObj as any).toBinary();
  const res = await fetch(
    `${baseUrl}/aiserver.v1.GrokBotService/SearchGrokBotTranscripts`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/proto",
        "Connect-Protocol-Version": "1",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: Buffer.from(bin),
    },
  );
  const rawBuf = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 200) {
    const txt = new TextDecoder().decode(rawBuf);
    return { status: res.status, errorJson: txt ? JSON.parse(txt) : {} };
  }
  return { status: res.status, decoded: ResType.fromBinary(rawBuf) };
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

/**
 * Generates a crisp 48x48 RGB PNG icon buffer (blue/cyan gradient card) for real file tile previewing.
 */
function buildSamplePreviewPngBytes(width = 48, height = 48): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = (crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer): Buffer => {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rawRows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0;
    for (let x = 0; x < width; x++) {
      const off = 1 + x * 3;
      const border = x < 3 || x >= width - 3 || y < 3 || y >= height - 3;
      row[off] = border ? 56 : Math.min(255, 28 + Math.floor((x / width) * 90));
      row[off + 1] = border ? 189 : Math.min(255, 110 + Math.floor((y / height) * 115));
      row[off + 2] = 248;
    }
    rawRows.push(row);
  }
  const idat = zlib.deflateSync(Buffer.concat(rawRows));
  return Buffer.concat([
    signature,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

interface IsolatedFtsHarness {
  readonly tmpDir: string;
  readonly jwtSecret: string;
  readonly baseUrl: string;
  readonly ledgerDb: ServerTranscriptLedgerDb;
  readonly auth: PkceAuthController;
  readonly httpServer: HttpEdgeServer;
  readonly fts: FtsSearchController;
  readonly existingAgents: Set<string>;
  readonly agentOwners: Map<string, string>;
  readonly principalA: AuthenticatedPrincipal;
  readonly principalB: AuthenticatedPrincipal;
  readonly tokenA: string;
  readonly tokenB: string;
  close(): Promise<void>;
}

async function createIsolatedFtsHarness(): Promise<IsolatedFtsHarness> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i3-fts-"));
  const jwtSecret = "m5-i3-fts-unit-jwt-secret-0123456789abcdef";
  const config = loadOpenGrokBotConfig({
    DATA_DIR: path.join(tmpDir, "data"),
    CURSOR_SCRATCH_DIR: path.join(tmpDir, "scratch"),
    LISTEN_HOST: "127.0.0.1",
    LISTEN_PORT: "0",
    PUBLIC_BASE_URL: "http://127.0.0.1:0",
    ADMIN_LOGIN_PASSWORD: "m5-i3-test-password",
    JWT_SECRET: jwtSecret,
    SANDBOX_MODE: "none",
  });
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(config.cursorScratchDir, { recursive: true });

  const auth = new PkceAuthController(config);
  const ledgerDb = new ServerTranscriptLedgerDb({ dataDir: config.dataDir });
  const existingAgents = new Set<string>();
  const agentOwners = new Map<string, string>();

  const dispatcher: ConnectRpcDispatcher = {
    unary: {},
    serverStream: {},
    enablePrunedReadOnlyFallback: true,
    implementedReadMethods: new Set<string>(),
    authorizeFallback: (req) => {
      if (!auth.authenticateRequest(req)) {
        throw ConnectRpcError.unauthenticated("missing or invalid Bearer access token");
      }
    },
  };

  const fts = registerFtsSearchController({
    config,
    ledgerDb,
    auth,
    getDefaultOwnerUserId: () => String(auth.getDefaultOwnerProfile().userId),
    getBoundOwnerForAgent: (agentId) => agentOwners.get(agentId),
    agentExists: (agentId) => existingAgents.has(agentId),
  });
  fts.registerOntoDispatcher(dispatcher);

  const httpServer = new HttpEdgeServer({
    config,
    auth,
    dispatcher,
  });
  const port = await httpServer.listen();
  assert.equal(FORBIDDEN_HOST_PORTS.has(port), false, `Bound forbidden port ${port}`);
  config.publicBaseUrl = httpServer.listenUrl;

  const principalA: AuthenticatedPrincipal = {
    userId: 1,
    authId: "github|tenant_alpha",
    email: "alpha@local.internal",
    sub: "github|tenant_alpha",
  };
  const principalB: AuthenticatedPrincipal = {
    userId: 2,
    authId: "github|tenant_bravo",
    email: "bravo@local.internal",
    sub: "github|tenant_bravo",
  };

  const tokenA = mintHs256Jwt(jwtSecret, {
    userId: 1,
    sub: principalA.sub,
    email: principalA.email,
  });
  const tokenB = mintHs256Jwt(jwtSecret, {
    userId: 2,
    sub: principalB.sub,
    email: principalB.email,
  });

  return {
    tmpDir,
    jwtSecret,
    baseUrl: httpServer.listenUrl,
    ledgerDb,
    auth,
    httpServer,
    fts,
    existingAgents,
    agentOwners,
    principalA,
    principalB,
    tokenA,
    tokenB,
    async close() {
      fts.close();
      await httpServer.close();
      ledgerDb.close();
      auth.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("M5-I3: Multi-Tenant SQLite FTS5 SearchGrokBotTranscripts Controller & Real Client Ctrl+K E2E", () => {
  it("Test 1: verifies MESSAGES & FILES full-text/prefix/phrase/diacritic search, limit=0 default 50 pagination, HMAC continuation & tamper rejection, plain '… ' snippets, and zero host path leakage", async () => {
    const h = await createIsolatedFtsHarness();
    try {
      const agentAlpha = "agent-alpha-01";
      const agentBeta = "agent-beta-02";
      h.existingAgents.add(agentAlpha);
      h.existingAgents.add(agentBeta);
      h.agentOwners.set(agentAlpha, "1");
      h.agentOwners.set(agentBeta, "1");

      // 1. Reject UNSPECIFIED target (0) and oversized (> 2048 chars) queries
      const unspecProto = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_UNSPECIFIED, query: "test", limit: 0 },
        h.tokenA,
      );
      assert.equal(unspecProto.status, 400);
      assert.equal(unspecProto.errorJson?.code, ConnectCode.InvalidArgument);

      const overlongRes = await callConnectJson(
        h.baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        { target: SEARCH_TARGET_MESSAGES, query: "x".repeat(2049), limit: 0 },
        h.tokenA,
      );
      assert.equal(overlongRes.status, 400);
      assert.equal(overlongRes.data.code, ConnectCode.InvalidArgument);

      // 2. Index messages covering prefix, exact quoted phrase, diacritic removal, and long context (> 30 tokens)
      const leadFiller = Array.from({ length: 22 }, (_, i) => `preword${i}`).join(" ");
      const trailFiller = Array.from({ length: 22 }, (_, i) => `postword${i}`).join(" ");

      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentAlpha,
        entryId: "msg-diacritic-1",
        entryKind: "message",
        body: {
          id: "msg-diacritic-1",
          kind: "message",
          role: "user",
          timestampMs: 1_735_000_100_000,
          content: `${leadFiller} Quantum Résumé Pipeline naïf deployment verified ${trailFiller}`,
        },
      });

      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentBeta,
        entryId: "msg-phrase-2",
        entryKind: "send-message",
        body: {
          id: "msg-phrase-2",
          kind: "send-message",
          timestampMs: 1_735_000_200_000,
          message: {
            type: "text",
            content: "Quantum Architecture Pipeline resumable checkpoint completed cleanly.",
          },
        },
      });

      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentAlpha,
        entryId: "msg-notice-3",
        entryKind: "notice",
        body: {
          id: "msg-notice-3",
          kind: "notice",
          timestampMs: 1_735_000_300_000,
          text: "System maintenance notice: zero-shared-disk gateway healthy on :9443.",
        },
      });

      // Prefix + diacritic-insensitive match ("resum" matches both "Résumé" and "resumable")
      const prefixProto = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "resum", limit: 0 },
        h.tokenA,
      );
      assert.equal(prefixProto.status, 200);
      assert.equal(prefixProto.decoded.complete, true);
      assert.equal(
        prefixProto.decoded.continuation,
        undefined,
        "complete=true response MUST omit continuation (never empty string)",
      );
      assert.equal(prefixProto.decoded.fileMatches.length, 0);
      assert.deepEqual(
        prefixProto.decoded.messageMatches.map((m: any) => m.entryId),
        ["msg-phrase-2", "msg-diacritic-1"],
        "Results must sort newest-first by timestampMs DESC",
      );

      // Verify plain-text '… ' snippet contract (0 HTML/<mark> tags, preserves leading word under client oO())
      const truncatedMatch = prefixProto.decoded.messageMatches.find(
        (m: any) => m.entryId === "msg-diacritic-1",
      );
      assert.ok(truncatedMatch);
      assert.equal(truncatedMatch.role, "user");
      assert.equal(truncatedMatch.seq > 0n, true);
      assert.equal(/<mark|<\/mark|<span/i.test(truncatedMatch.snippet), false);
      assert.equal(
        truncatedMatch.snippet.startsWith("\u2026 "),
        true,
        `Expected truncated snippet to start with '… ' (ellipsis + space), got: ${JSON.stringify(truncatedMatch.snippet)}`,
      );
      const firstTokenAfterEllipsis = truncatedMatch.snippet.slice(2).split(" ")[0]!;
      assert.equal(
        clientLeadingEllipsisTrim(truncatedMatch.snippet).startsWith(firstTokenAfterEllipsis),
        true,
        "Client oO() leading-ellipsis trimmer must preserve the first whole token",
      );

      // Diacritic-stripped query "resume naif" matches "Résumé ... naïf"
      const diacriticJson = await callConnectJson(
        h.baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        { target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES", query: "resume naif", limit: 0 },
        h.tokenA,
      );
      assert.equal(diacriticJson.status, 200);
      assert.deepEqual(
        diacriticJson.data.messageMatches.map((m: any) => m.entryId),
        ["msg-diacritic-1"],
      );
      assert.equal("continuation" in diacriticJson.data, false);

      // Exact quoted phrase search: '"Quantum Résumé"' hits msg-diacritic-1, '"Quantum Pipeline"' hits 0 (not adjacent)
      const exactPhraseHit = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: '"Quantum Résumé"', limit: 0 },
        h.principalA,
      );
      assert.deepEqual(
        exactPhraseHit.messageMatches.map((m) => m.entryId),
        ["msg-diacritic-1"],
      );

      const nonAdjacentPhrase = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: '"Quantum Pipeline"', limit: 0 },
        h.principalA,
      );
      assert.deepEqual(nonAdjacentPhrase.messageMatches, []);
      assert.equal(nonAdjacentPhrase.complete, true);
      assert.equal(nonAdjacentPhrase.continuation, undefined);

      // Unbalanced quotes & FTS5 operator keywords must never cause SQLite FTS5 syntax errors
      const syntaxGuardRes = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: '"unbalanced NEAR OR NOT body:secret *', limit: 0 },
        h.principalA,
      );
      assert.equal(syntaxGuardRes.complete, true);

      // 3. FILES target: SAND_ATTACHMENT_KINDS classification & strict Host-A filesystem path stripping
      const attachmentFixtures: Array<{
        entryId: string;
        kind: "user-attachment" | "send-message";
        fileName: string;
        urlOrPath: string;
        expectedKind: string;
        expectSource: boolean;
        width?: number;
        height?: number;
      }> = [
        {
          entryId: "att-pdf-hostpath",
          kind: "user-attachment",
          fileName: "nebula-spec-v2.pdf",
          urlOrPath: "/home/box/.openclaw/secret-host-dir/nebula-spec-v2.pdf",
          expectedKind: "pdf",
          expectSource: false,
        },
        {
          entryId: "att-img-http",
          kind: "send-message",
          fileName: "nebula-diagram.png",
          urlOrPath: "https://cdn.example.internal/blobs/nebula-diagram.png?sig=abc",
          expectedKind: "image",
          expectSource: true,
          width: 1280,
          height: 720,
        },
        {
          entryId: "att-csv-datadir",
          kind: "user-attachment",
          fileName: "nebula-metrics.csv",
          urlOrPath: `${h.tmpDir}/data/blobs/nebula-metrics.csv`,
          expectedKind: "table",
          expectSource: false,
        },
        {
          entryId: "att-zip-archive",
          kind: "send-message",
          fileName: "nebula-bundle.tar.gz",
          urlOrPath: "file:///home/box/nebula-bundle.tar.gz",
          expectedKind: "archive",
          expectSource: false,
        },
        {
          entryId: "att-md-doc",
          kind: "user-attachment",
          fileName: "nebula-runbook.md",
          urlOrPath: "/var/data/nebula-runbook.md",
          expectedKind: "markdown",
          expectSource: false,
        },
      ];

      let attTs = 1_735_001_000_000;
      for (const fix of attachmentFixtures) {
        attTs += 1_000;
        if (fix.kind === "user-attachment") {
          h.ledgerDb.appendOrUpdateEntry({
            agentId: agentAlpha,
            entryId: fix.entryId,
            entryKind: "user-attachment",
            body: {
              id: fix.entryId,
              kind: "user-attachment",
              file_name: fix.fileName,
              file_path: fix.urlOrPath,
              timestampMs: attTs,
              ...(fix.width ? { width: fix.width } : {}),
              ...(fix.height ? { height: fix.height } : {}),
            },
          });
        } else {
          h.ledgerDb.appendOrUpdateEntry({
            agentId: agentBeta,
            entryId: fix.entryId,
            entryKind: "send-message",
            body: {
              id: fix.entryId,
              kind: "send-message",
              timestampMs: attTs,
              message: {
                type: "attachment",
                file_name: fix.fileName,
                url: fix.urlOrPath,
                ...(fix.width ? { width: fix.width } : {}),
                ...(fix.height ? { height: fix.height } : {}),
              },
            },
          });
        }
      }

      const filesProto = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_FILES, query: "nebula", limit: 0 },
        h.tokenA,
      );
      assert.equal(filesProto.status, 200);
      assert.equal(filesProto.decoded.messageMatches.length, 0);
      assert.equal(filesProto.decoded.fileMatches.length, 5);
      assert.equal(filesProto.decoded.complete, true);
      assert.equal(filesProto.decoded.continuation, undefined);

      for (const fm of filesProto.decoded.fileMatches) {
        assert.equal(
          SAND_ATTACHMENT_KINDS.includes(fm.kind),
          true,
          `Unexpected kind ${fm.kind}`,
        );
        const expected = attachmentFixtures.find((f) => f.entryId === fm.entryId)!;
        assert.equal(fm.kind, expected.expectedKind);
        if (expected.expectSource) {
          assert.equal(fm.source, expected.urlOrPath);
          assert.equal(fm.width, 1280);
          assert.equal(fm.height, 720);
        } else {
          assert.equal(
            fm.source,
            undefined,
            `Host filesystem path leaked in source for ${fm.entryId}: ${String(fm.source)}`,
          );
        }
        assert.equal(String(fm.source ?? "").includes("/home/"), false);
        assert.equal(String(fm.source ?? "").includes(h.tmpDir), false);
      }

      // 4. limit === 0 defaults to DEFAULT_SEARCH_LIMIT (50) & HMAC keyset pagination over 55 records
      for (let i = 1; i <= 55; i++) {
        h.ledgerDb.appendOrUpdateEntry({
          agentId: i % 2 === 0 ? agentAlpha : agentBeta,
          entryId: `bulk-msg-${String(i).padStart(3, "0")}`,
          entryKind: "message",
          body: {
            id: `bulk-msg-${String(i).padStart(3, "0")}`,
            kind: "message",
            role: i % 2 === 0 ? "assistant" : "user",
            timestampMs: 1_735_010_000_000 + i * 100,
            content: `Hyperion pagination benchmark record #${i} verified`,
          },
        });
      }

      // limit: 0 -> returns 50 items + complete: false + non-empty continuation
      const page1Default = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "Hyperion", limit: 0 },
        h.tokenA,
      );
      assert.equal(page1Default.status, 200);
      assert.equal(page1Default.decoded.messageMatches.length, DEFAULT_SEARCH_LIMIT);
      assert.equal(page1Default.decoded.complete, false);
      assert.equal(typeof page1Default.decoded.continuation, "string");
      assert.ok(page1Default.decoded.continuation.length > 20);

      // Page 2 using continuation with limit: 0 -> returns remaining 5 items + complete: true + continuation: undefined
      const page2Default = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "Hyperion",
          limit: 0,
          continuation: page1Default.decoded.continuation,
        },
        h.tokenA,
      );
      assert.equal(page2Default.status, 200);
      assert.equal(page2Default.decoded.messageMatches.length, 5);
      assert.equal(page2Default.decoded.complete, true);
      assert.equal(page2Default.decoded.continuation, undefined);

      const mergedIds = [
        ...page1Default.decoded.messageMatches.map((m: any) => m.entryId),
        ...page2Default.decoded.messageMatches.map((m: any) => m.entryId),
      ];
      assert.equal(new Set(mergedIds).size, 55, "Keyset pagination must produce 0 duplicates across pages");
      assert.equal(mergedIds[0], "bulk-msg-055");
      assert.equal(mergedIds[54], "bulk-msg-001");

      // limit > 100 clamps to MAX_SEARCH_LIMIT (100)
      const clampedRes = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: "Hyperion", limit: 999 },
        h.principalA,
      );
      assert.equal(clampedRes.messageMatches.length, 55);
      assert.equal(MAX_SEARCH_LIMIT, 100);
      assert.equal(clampedRes.complete, true);

      // agentId & beforeSeq filters
      const scopedAlpha = h.fts.searchTranscripts(
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "Hyperion",
          limit: 100,
          agentId: agentAlpha,
          beforeSeq: 10n,
        },
        h.principalA,
      );
      assert.ok(scopedAlpha.messageMatches.length > 0);
      for (const m of scopedAlpha.messageMatches) {
        assert.equal(m.agentId, agentAlpha);
        assert.equal(m.seq < 10n, true);
      }

      // Tampered HMAC signature & mismatched query parameter on continuation -> 400 InvalidArgument
      const cursorToken = String(page1Default.decoded.continuation);
      const flippedChar = cursorToken.endsWith("A") ? "B" : "A";
      const tamperedSig = cursorToken.slice(0, -1) + flippedChar;

      const tamperedRes = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "Hyperion",
          limit: 10,
          continuation: tamperedSig,
        },
        h.tokenA,
      );
      assert.equal(tamperedRes.status, 400);
      assert.equal(tamperedRes.errorJson?.code, ConnectCode.InvalidArgument);

      const wrongQueryRes = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "DifferentKeyword",
          limit: 10,
          continuation: cursorToken,
        },
        h.tokenA,
      );
      assert.equal(wrongQueryRes.status, 400);
      assert.equal(wrongQueryRes.errorJson?.code, ConnectCode.InvalidArgument);
    } finally {
      await h.close();
    }
  });

  it("Test 2: skips streaming:true deltas and synchronously purges entries on RollBack, StartFresh, onDeleteAgent, and cold-boot/corrupt-db rebuilds", async () => {
    const h = await createIsolatedFtsHarness();
    try {
      const agentLive = "agent-lifecycle-01";
      const agentDoomed = "agent-delete-02";
      h.existingAgents.add(agentLive);
      h.existingAgents.add(agentDoomed);
      h.agentOwners.set(agentLive, "1");
      h.agentOwners.set(agentDoomed, "1");

      // 1. Streaming write-amplification guard: 12 partial streaming deltas must produce 0 FTS5 hits
      let streamSeq: bigint | undefined;
      for (let chunkIdx = 1; chunkIdx <= 12; chunkIdx++) {
        const rec = h.ledgerDb.upsertLiveStreamingEntry({
          agentId: agentLive,
          ...(streamSeq !== undefined ? { seq: streamSeq } : {}),
          entryId: "stream-bubble-1",
          entryKind: "send-message",
          body: {
            id: "stream-bubble-1",
            kind: "send-message",
            timestampMs: 1_735_020_000_000,
            streaming: true,
            message: {
              type: "text",
              content: `AuroraStreamingKeyword partial delta #${chunkIdx}`,
            },
          },
        });
        streamSeq = rec.seq;
      }

      const whileStreaming = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: "AuroraStreamingKeyword", limit: 0 },
        h.principalA,
      );
      assert.equal(
        whileStreaming.messageMatches.length,
        0,
        "Transient streaming:true frames must NEVER be indexed into FTS5",
      );

      // Finalize settled entry (streaming: false) -> immediately indexed once!
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        seq: streamSeq,
        entryId: "stream-bubble-1",
        entryKind: "send-message",
        body: {
          id: "stream-bubble-1",
          kind: "send-message",
          timestampMs: 1_735_020_000_500,
          streaming: false,
          message: {
            type: "text",
            content: "AuroraStreamingKeyword finalized durable assistant answer.",
          },
        },
      });

      const afterSettled = h.fts.searchTranscripts(
        { target: SEARCH_TARGET_MESSAGES, query: "AuroraStreamingKeyword", limit: 0 },
        h.principalA,
      );
      assert.equal(afterSettled.messageMatches.length, 1);
      assert.equal(afterSettled.messageMatches[0]?.entryId, "stream-bubble-1");

      // 2. RollBackGrokBotConversation (`ledgerDb.rollBackLastTurn`) synchronous purge
      // Turn 1 (kept)
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        entryId: "turn1-user",
        entryKind: "message",
        body: {
          id: "turn1-user",
          kind: "message",
          role: "user",
          timestampMs: 1_735_020_010_000,
          content: "KeptTurnBaselineKeyword initial architecture question",
        },
      });
      // Turn 2 (to be rolled back: user prompt + attachment + assistant reply)
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        entryId: "turn2-user",
        entryKind: "message",
        body: {
          id: "turn2-user",
          kind: "message",
          role: "user",
          timestampMs: 1_735_020_020_000,
          content: "EphemeralRollbackSecretToken please analyze attached dump",
        },
      });
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        entryId: "turn2-file",
        entryKind: "user-attachment",
        body: {
          id: "turn2-file",
          kind: "user-attachment",
          file_name: "rollback-memory-dump.json",
          file_path: "/tmp/rollback-memory-dump.json",
          timestampMs: 1_735_020_021_000,
        },
      });
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        entryId: "turn2-assistant",
        entryKind: "send-message",
        body: {
          id: "turn2-assistant",
          kind: "send-message",
          timestampMs: 1_735_020_022_000,
          message: {
            type: "text",
            content: "EphemeralRollbackSecretToken analysis complete.",
          },
        },
      });

      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "EphemeralRollbackSecretToken", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        2,
      );
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_FILES, query: "rollback-memory-dump", limit: 0 },
          h.principalA,
        ).fileMatches.length,
        1,
      );

      const rbRes = h.ledgerDb.rollBackLastTurn(agentLive);
      assert.equal(rbRes.deletedEntries.length, 3);

      // Immediately 0 matches for rolled-back message & file, while Turn 1 remains intact
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "EphemeralRollbackSecretToken", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        0,
        "Rolled-back messages must have 0 ghost hits immediately",
      );
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_FILES, query: "rollback-memory-dump", limit: 0 },
          h.principalA,
        ).fileMatches.length,
        0,
        "Rolled-back files must have 0 ghost hits immediately",
      );
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "KeptTurnBaselineKeyword", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        1,
      );

      // 3. StartFreshGrokBotConversation (`ledgerDb.startFreshGeneration`) synchronous generation purge
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        entryId: "gen1-file",
        entryKind: "user-attachment",
        body: {
          id: "gen1-file",
          kind: "user-attachment",
          file_name: "gen1-obsolete-diagram.pdf",
          file_path: "/tmp/gen1-obsolete-diagram.pdf",
          timestampMs: 1_735_020_025_000,
        },
      });
      const sf = h.ledgerDb.startFreshGeneration(agentLive);
      assert.equal(sf.newGeneration, 2);

      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "KeptTurnBaselineKeyword", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        0,
        "Prior generation messages must be purged on StartFresh",
      );
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_FILES, query: "gen1-obsolete-diagram", limit: 0 },
          h.principalA,
        ).fileMatches.length,
        0,
        "Prior generation attachments must be purged on StartFresh",
      );

      // Generation 2 new entry is indexed cleanly
      h.ledgerDb.appendOrUpdateEntry({
        agentId: agentLive,
        generation: 2,
        entryId: "gen2-fresh-msg",
        entryKind: "message",
        body: {
          id: "gen2-fresh-msg",
          kind: "message",
          role: "user",
          timestampMs: 1_735_020_030_000,
          content: "FreshGenerationTwoPhoenixKeyword active",
        },
      });
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "FreshGenerationTwoPhoenixKeyword", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        1,
      );

      // 4. DeleteGrokBotAgent (`onDeleteAgent`) synchronous multi-session purge
      for (const sid of ["", "thread-sub-session"]) {
        h.ledgerDb.appendOrUpdateEntry({
          agentId: agentDoomed,
          sessionId: sid,
          entryId: `doomed-msg-${sid || "root"}`,
          entryKind: "message",
          body: {
            id: `doomed-msg-${sid || "root"}`,
            kind: "message",
            role: "user",
            timestampMs: 1_735_020_040_000,
            content: "DoomedAgentObsidianVaultKeyword across sessions",
          },
        });
        h.ledgerDb.appendOrUpdateEntry({
          agentId: agentDoomed,
          sessionId: sid,
          entryId: `doomed-file-${sid || "root"}`,
          entryKind: "user-attachment",
          body: {
            id: `doomed-file-${sid || "root"}`,
            kind: "user-attachment",
            file_name: `obsidian-vault-${sid || "root"}.pdf`,
            file_path: "/tmp/obsidian.pdf",
            timestampMs: 1_735_020_041_000,
          },
        });
      }
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "DoomedAgentObsidianVaultKeyword", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        2,
      );

      h.ledgerDb.deleteAgentData(agentDoomed);
      h.existingAgents.delete(agentDoomed);
      h.agentOwners.delete(agentDoomed);
      h.fts.onDeleteAgent(agentDoomed);

      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_MESSAGES, query: "DoomedAgentObsidianVaultKeyword", limit: 0 },
          h.principalA,
        ).messageMatches.length,
        0,
      );
      assert.equal(
        h.fts.searchTranscripts(
          { target: SEARCH_TARGET_FILES, query: "obsidian-vault", limit: 0 },
          h.principalA,
        ).fileMatches.length,
        0,
      );

      // 5. Cold-boot reconciliation: close FTS, delete fts-search.db, reboot -> only active Gen 2 non-deleted rows re-indexed!
      const ftsDbPath = path.join(h.tmpDir, "data", "fts-search.db");
      h.fts.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        fs.rmSync(`${ftsDbPath}${suffix}`, { force: true });
      }

      const rebootedFts = registerFtsSearchController({
        config: { dataDir: path.join(h.tmpDir, "data"), jwtSecret: h.jwtSecret },
        ledgerDb: h.ledgerDb,
        getDefaultOwnerUserId: () => "1",
        getBoundOwnerForAgent: (id) => h.agentOwners.get(id),
        agentExists: (id) => h.existingAgents.has(id),
      });
      try {
        assert.equal(
          rebootedFts.searchTranscripts(
            { target: SEARCH_TARGET_MESSAGES, query: "FreshGenerationTwoPhoenixKeyword", limit: 0 },
            h.principalA,
          ).messageMatches.length,
          1,
        );
        assert.equal(
          rebootedFts.searchTranscripts(
            { target: SEARCH_TARGET_MESSAGES, query: "KeptTurnBaselineKeyword", limit: 0 },
            h.principalA,
          ).messageMatches.length,
          0,
          "Cold-boot reconciliation must NOT resurrect archived Generation 1 entries",
        );
        assert.equal(
          rebootedFts.searchTranscripts(
            { target: SEARCH_TARGET_MESSAGES, query: "EphemeralRollbackSecretToken", limit: 0 },
            h.principalA,
          ).messageMatches.length,
          0,
          "Cold-boot reconciliation must NOT resurrect rolled-back tombstoned entries",
        );

        // Also verify explicit rebuildFromLedger() idempotency
        rebootedFts.rebuildFromLedger();
        assert.equal(
          rebootedFts.searchTranscripts(
            { target: SEARCH_TARGET_MESSAGES, query: "FreshGenerationTwoPhoenixKeyword", limit: 0 },
            h.principalA,
          ).messageMatches.length,
          1,
        );
      } finally {
        rebootedFts.close();
      }
    } finally {
      await h.close();
    }
  });

  it("Test 3: enforces 4-layer multi-tenant userId security isolation (401 unauthenticated, 403 cross-tenant agentId, 0 cross-tenant hits, 400 cross-tenant continuation replay)", async () => {
    const h = await createIsolatedFtsHarness();
    try {
      const tenantAAgent = "agent-tenant-a-vault";
      const tenantADefaultUnboundAgent = "agent-default-boot-unbound";
      const tenantBAgent = "agent-tenant-b-vault";

      h.existingAgents.add(tenantAAgent);
      h.existingAgents.add(tenantADefaultUnboundAgent);
      h.existingAgents.add(tenantBAgent);

      h.agentOwners.set(tenantAAgent, "1");
      // tenantADefaultUnboundAgent intentionally omitted from agentOwners -> belongs to defaultOwnerUserId ("1")
      h.agentOwners.set(tenantBAgent, "2");

      // Seed Tenant A confidential entries (4 entries so we can mint a real Tenant A continuation token with limit=2)
      for (let i = 1; i <= 4; i++) {
        h.ledgerDb.appendOrUpdateEntry({
          agentId: tenantAAgent,
          entryId: `ta-secret-msg-${i}`,
          entryKind: "message",
          body: {
            id: `ta-secret-msg-${i}`,
            kind: "message",
            role: "user",
            timestampMs: 1_735_030_000_000 + i * 1000,
            content: `ProjectKronosTopSecretAlphaPayload sharedKeywordCommon #${i}`,
          },
        });
      }
      h.ledgerDb.appendOrUpdateEntry({
        agentId: tenantAAgent,
        entryId: "ta-secret-file",
        entryKind: "user-attachment",
        body: {
          id: "ta-secret-file",
          kind: "user-attachment",
          file_name: "kronos-private-keys.pdf",
          file_path: "/home/box/kronos-private-keys.pdf",
          timestampMs: 1_735_030_010_000,
        },
      });
      h.ledgerDb.appendOrUpdateEntry({
        agentId: tenantADefaultUnboundAgent,
        entryId: "ta-boot-msg",
        entryKind: "message",
        body: {
          id: "ta-boot-msg",
          kind: "message",
          role: "assistant",
          timestampMs: 1_735_030_015_000,
          content: "DefaultBootAgentSecretPayload visible only to default owner userId=1",
        },
      });

      // Seed Tenant B entry sharing `sharedKeywordCommon`
      h.ledgerDb.appendOrUpdateEntry({
        agentId: tenantBAgent,
        entryId: "tb-own-msg",
        entryKind: "message",
        body: {
          id: "tb-own-msg",
          kind: "message",
          role: "user",
          timestampMs: 1_735_030_020_000,
          content: "TenantBravoWorkspacePayload sharedKeywordCommon isolated",
        },
      });

      // Layer 0: Unauthenticated / invalid JWT / expired JWT -> 401 Unauthenticated
      const noAuthRes = await callConnectJson(
        h.baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        { target: SEARCH_TARGET_MESSAGES, query: "sharedKeywordCommon", limit: 0 },
      );
      assert.equal(noAuthRes.status, 401);
      assert.equal(noAuthRes.data.code, ConnectCode.Unauthenticated);

      const expiredToken = mintHs256Jwt(h.jwtSecret, {
        userId: 2,
        sub: "github|tenant_bravo",
        email: "bravo@local.internal",
        expOffsetSec: -60,
      });
      const expiredRes = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "sharedKeywordCommon", limit: 0 },
        expiredToken,
      );
      assert.equal(expiredRes.status, 401);
      assert.equal(expiredRes.errorJson?.code, ConnectCode.Unauthenticated);

      // Layer 1 & 2: Tenant B global search for Tenant A confidential keywords -> 0 hits!
      const bProbeAlphaMsg = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "ProjectKronosTopSecretAlphaPayload", limit: 0 },
        h.tokenB,
      );
      assert.equal(bProbeAlphaMsg.status, 200);
      assert.equal(bProbeAlphaMsg.decoded.messageMatches.length, 0);
      assert.equal(bProbeAlphaMsg.decoded.complete, true);

      const bProbeBootMsg = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "DefaultBootAgentSecretPayload", limit: 0 },
        h.tokenB,
      );
      assert.equal(bProbeBootMsg.status, 200);
      assert.equal(bProbeBootMsg.decoded.messageMatches.length, 0);

      const bProbeAlphaFile = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_FILES, query: "kronos-private-keys", limit: 0 },
        h.tokenB,
      );
      assert.equal(bProbeAlphaFile.status, 200);
      assert.equal(bProbeAlphaFile.decoded.fileMatches.length, 0);

      // Shared keyword search returns ONLY each tenant's own rows
      const bShared = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "sharedKeywordCommon", limit: 0 },
        h.tokenB,
      );
      assert.deepEqual(
        bShared.decoded.messageMatches.map((m: any) => m.agentId),
        [tenantBAgent],
      );

      // Layer 3: Tenant B explicitly passing Tenant A's agentId (bound or unbound default-owner) -> 403 PermissionDenied
      const bExplicitCrossAgent = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "sharedKeywordCommon",
          limit: 0,
          agentId: tenantAAgent,
        },
        h.tokenB,
      );
      assert.equal(bExplicitCrossAgent.status, 403);
      assert.equal(bExplicitCrossAgent.errorJson?.code, ConnectCode.PermissionDenied);

      const bExplicitBootAgent = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "DefaultBootAgentSecretPayload",
          limit: 0,
          agentId: tenantADefaultUnboundAgent,
        },
        h.tokenB,
      );
      assert.equal(bExplicitBootAgent.status, 403);
      assert.equal(bExplicitBootAgent.errorJson?.code, ConnectCode.PermissionDenied);

      // Layer 4: Tenant A mints valid HMAC continuation cursor; Tenant B replays it -> 400 InvalidArgument
      const aPage1 = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "sharedKeywordCommon", limit: 2 },
        h.tokenA,
      );
      assert.equal(aPage1.status, 200);
      assert.equal(aPage1.decoded.complete, false);
      assert.ok(aPage1.decoded.continuation);

      const bReplayCursor = await callSearchConnectProto(
        h.baseUrl,
        {
          target: SEARCH_TARGET_MESSAGES,
          query: "sharedKeywordCommon",
          limit: 2,
          continuation: aPage1.decoded.continuation,
        },
        h.tokenB,
      );
      assert.equal(
        bReplayCursor.status === 400 || bReplayCursor.status === 403,
        true,
        `Expected 400/403 rejecting cross-tenant continuation cursor, got ${bReplayCursor.status}`,
      );

      // Verify SQLite metadata user_id update via rebindAgentOwner without rewriting FTS5 virtual postings
      h.agentOwners.set(tenantADefaultUnboundAgent, "2");
      h.fts.rebindAgentOwner(tenantADefaultUnboundAgent, 2);

      const bAfterClaim = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "DefaultBootAgentSecretPayload", limit: 0 },
        h.tokenB,
      );
      assert.equal(bAfterClaim.status, 200);
      assert.deepEqual(
        bAfterClaim.decoded.messageMatches.map((m: any) => m.entryId),
        ["ta-boot-msg"],
      );

      const aAfterClaim = await callSearchConnectProto(
        h.baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "DefaultBootAgentSecretPayload", limit: 0 },
        h.tokenA,
      );
      assert.equal(aAfterClaim.decoded.messageMatches.length, 0);
    } finally {
      await h.close();
    }
  });

  it("Test 4: launches real unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb (143..152), opens Ctrl+K Command Palette, executes live FTS5 SearchGrokBotTranscripts (MESSAGES + FILES), and captures real client screenshot", async () => {
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-i3-e2e-"));
    const ADMIN_PASSWORD = "m5-i3-e2e-admin-password";
    const previewPngBytes = buildSamplePreviewPngBytes(48, 48);

    // Local mock OpenAI SSE server + static PNG preview endpoint (zero external internet access)
    const auxServer = http.createServer((req, res) => {
      const reqUrl = req.url ?? "/";
      if (req.method === "GET" && reqUrl.startsWith("/assets/zephyr-topology-diagram.png")) {
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": String(previewPngBytes.byteLength),
          "Cache-Control": "public, max-age=300",
        });
        res.end(previewPngBytes);
        return;
      }
      if (req.method === "POST" && reqUrl.startsWith("/v1/chat/completions")) {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          let parsedBody: { messages?: OpenAIChatRequestMessage[]; stream?: boolean } = {};
          try {
            parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            // Ignore
          }
          const sysText = String(parsedBody.messages?.[0]?.content ?? "");
          const isAuxClassifier =
            parsedBody.stream === false ||
            sysText.includes("title") ||
            sysText.includes("memory") ||
            sysText.includes("NONE");
          if (isAuxClassifier) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                id: "chatcmpl-aux",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "NONE" }, finish_reason: "stop" }],
              }),
            );
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-m5",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: { role: "assistant", content: "Ready." }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-m5",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => auxServer.listen(0, "127.0.0.1", () => resolve()));
    const auxPort = (auxServer.address() as AddressInfo).port;
    assert.equal(FORBIDDEN_HOST_PORTS.has(auxPort), false);
    const auxBaseUrl = `http://127.0.0.1:${auxPort}`;

    let service: RunningOpenGrokBotService | undefined;
    let fts: FtsSearchController | undefined;
    let xvfb: ChildProcess | undefined;
    let grokProc: ChildProcess | undefined;
    let clientTmp = "";

    try {
      const cfg = loadOpenGrokBotConfig({
        DATA_DIR: path.join(tmpRoot, "data"),
        CURSOR_SCRATCH_DIR: path.join(tmpRoot, "scratch"),
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        PUBLIC_BASE_URL: "http://127.0.0.1:0",
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        JWT_SECRET: "m5-i3-e2e-jwt-secret-key-0123456789abcdef",
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: `${auxBaseUrl}/v1`,
        OPENAI_API_KEY: "sk-local-m5-i3",
        OPENAI_MODEL: "grok-4-fast",
        SANDBOX_MODE: "none",
      });

      service = await bootOpenGrokBotService(cfg);
      assert.equal(FORBIDDEN_HOST_PORTS.has(service.port), false);
      const baseUrl = service.listenUrl;

      // Non-invasively attach FtsSearchController onto RunningOpenGrokBotService's live ConnectRpcDispatcher
      const internalAdapter = service.serviceAdapter as unknown as {
        agentOwners?: Map<string, string>;
      };
      const sessionStore = (service.host.sandHost.transcript as any)?.sessionStore;

      fts = registerFtsSearchController({
        config: service.config,
        ledgerDb: service.ledgerDb,
        auth: service.auth,
        getDefaultOwnerUserId: () => String(service!.auth.getDefaultOwnerProfile().userId),
        getBoundOwnerForAgent: (agentId) =>
          service!.workerPool.getBoundUserForAgent(agentId) ??
          internalAdapter.agentOwners?.get(agentId),
        agentExists: (agentId) => Boolean(sessionStore?.agentExists?.(agentId)),
      });
      fts.registerOntoDispatcher(service.httpServer as any);

      // Verify FTS SQLite WAL index exists in dataDir
      const ftsDbFile = path.join(service.config.dataDir, "fts-search.db");
      assert.equal(fs.existsSync(ftsDbFile), true);
      const checkWalDb = new DatabaseSync(ftsDbFile, { readOnly: true });
      const journalMode = (
        checkWalDb.prepare("PRAGMA journal_mode").get() as { journal_mode?: string }
      )?.journal_mode;
      checkWalDb.close();
      assert.equal(String(journalMode).toLowerCase(), "wal");

      // Pre-seed 6 real conversations via ConnectRPC so ListGrokBotAgents renders the full vertical sidebar
      // and me.has(agentId) in Command Palette admits every returned match!
      const token = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
      const ensureMain = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
        {},
        token,
      );
      assert.equal(ensureMain.status, 200);
      const mainAgentId = String(ensureMain.data.agentId ?? ensureMain.data.agent?.id ?? "");
      assert.ok(mainAgentId.length > 0);

      const conversationSpecs = [
        {
          name: "Production Cluster Rollout",
          zephyrUser:
            "Please verify the Zephyr consensus Raft quorum election timeout before rolling out v0.5.0 to production.",
          zephyrAssistant:
            "Verified: Zephyr consensus Raft quorum maintains sub-40ms failover across all 5 regional control-plane nodes.",
          pdfAttachment: "zephyr-architecture-audit.pdf",
        },
        {
          name: "Zero-Shared-Disk Security Audit",
          zephyrUser:
            "Did the Zephyr tenant isolation red-team benchmark confirm zero cross-tenant token leakage under SQLite FTS5?",
          zephyrAssistant:
            "Confirmed: Zephyr HMAC-SHA256 continuation cursors and strict user_id predicates passed 100% of red-team probes.",
          pngAttachment: "zephyr-topology-diagram.png",
        },
        {
          name: "Quarterly Storage Benchmark",
          zephyrUser:
            "Compare Zephyr WAL incremental indexing throughput against legacy unindexed full-table transcript scans.",
          zephyrAssistant:
            "Zephyr FTS5 prefix='2 3' unicode61 indexing cut p99 transcript search latency from 480ms down to 1.8ms.",
        },
        {
          name: "Edge Gateway TLS Rotation",
          zephyrUser: "Rotate mTLS certificates on the north-south ingress proxy cluster.",
          zephyrAssistant: "All edge ingress certificates rotated with zero dropped streams.",
        },
        {
          name: "ACP Sandbox Pool Sizing",
          zephyrUser: "Check warm worker container pool capacity for peak afternoon load.",
          zephyrAssistant: "Worker pool has 12 pre-warmed isolated sandboxes ready.",
        },
      ];

      const createdAgentIds: string[] = [mainAgentId];
      let baseTs = Date.now() - 300_000;

      // Seed active main conversation with a readable transcript backdrop too
      service.ledgerDb.appendOrUpdateEntry({
        agentId: mainAgentId,
        entryId: "main-welcome-user",
        entryKind: "message",
        body: {
          id: "main-welcome-user",
          kind: "message",
          role: "user",
          timestampMs: baseTs,
          content: "Summarize today's Zephyr FTS5 search rollout readiness and attached architecture artifacts.",
        },
      });
      service.ledgerDb.appendOrUpdateEntry({
        agentId: mainAgentId,
        entryId: "main-welcome-assistant",
        entryKind: "send-message",
        body: {
          id: "main-welcome-assistant",
          kind: "send-message",
          timestampMs: baseTs + 1_000,
          streaming: false,
          message: {
            type: "text",
            content:
              "All Milestone 5 full-text search indexes are online. Press Ctrl+K anytime to search messages and attachments across every conversation.",
          },
        },
      });

      for (const spec of conversationSpecs) {
        baseTs += 20_000;
        const created = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/CreateGrokBotAgent",
          { name: spec.name },
          token,
        );
        assert.equal(created.status, 200);
        const aid = String(created.data.agent?.id ?? created.data.agent?.agentId ?? "");
        assert.ok(aid.length > 0);
        createdAgentIds.push(aid);

        service.ledgerDb.appendOrUpdateEntry({
          agentId: aid,
          entryId: `u-${aid.slice(0, 8)}`,
          entryKind: "message",
          body: {
            id: `u-${aid.slice(0, 8)}`,
            kind: "message",
            role: "user",
            timestampMs: baseTs,
            content: spec.zephyrUser,
          },
        });

        if (spec.pdfAttachment) {
          service.ledgerDb.appendOrUpdateEntry({
            agentId: aid,
            entryId: `att-pdf-${aid.slice(0, 8)}`,
            entryKind: "user-attachment",
            body: {
              id: `att-pdf-${aid.slice(0, 8)}`,
              kind: "user-attachment",
              file_name: spec.pdfAttachment,
              file_path: `/home/box/private-unexposed/${spec.pdfAttachment}`,
              mime_type: "application/pdf",
              timestampMs: baseTs + 500,
            },
          });
        }

        if (spec.pngAttachment) {
          service.ledgerDb.appendOrUpdateEntry({
            agentId: aid,
            entryId: `att-png-${aid.slice(0, 8)}`,
            entryKind: "send-message",
            body: {
              id: `att-png-${aid.slice(0, 8)}`,
              kind: "send-message",
              timestampMs: baseTs + 700,
              streaming: false,
              message: {
                type: "attachment",
                file_name: spec.pngAttachment,
                url: `${auxBaseUrl}/assets/zephyr-topology-diagram.png`,
                mime_type: "image/png",
                width: 48,
                height: 48,
              },
            },
          });
        }

        service.ledgerDb.appendOrUpdateEntry({
          agentId: aid,
          entryId: `a-${aid.slice(0, 8)}`,
          entryKind: "send-message",
          body: {
            id: `a-${aid.slice(0, 8)}`,
            kind: "send-message",
            timestampMs: baseTs + 1_200,
            streaming: false,
            message: {
              type: "text",
              content: spec.zephyrAssistant,
            },
          },
        });
      }

      // Sanity-verify pre-seeded FTS5 hits over binary ConnectRPC before launching desktop client
      const preflightMsgs = await callSearchConnectProto(
        baseUrl,
        { target: SEARCH_TARGET_MESSAGES, query: "zephyr", limit: 0 },
        token,
      );
      assert.equal(preflightMsgs.status, 200);
      assert.equal(
        preflightMsgs.decoded.messageMatches.length,
        7,
        "Expected 7 pre-seeded 'zephyr' message hits across 4 conversations",
      );
      const preflightFiles = await callSearchConnectProto(
        baseUrl,
        { target: SEARCH_TARGET_FILES, query: "zephyr", limit: 0 },
        token,
      );
      assert.equal(preflightFiles.status, 200);
      assert.equal(
        preflightFiles.decoded.fileMatches.length,
        2,
        "Expected 2 pre-seeded 'zephyr' file hits (PDF + PNG)",
      );

      // Keep mainAgentId selected with pinnedAgents=[] for clean vertical sidebar layout
      await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
        { agentId: mainAgentId },
        token,
      );

      // Strict M5-I3 dedicated Xvfb display range: 143..152 ONLY!
      const displayNum = findFreeDisplay(143, 152);
      assert.ok(
        displayNum >= 143 && displayNum <= 152,
        `Xvfb display ${displayNum} outside M5-I3 dedicated range 143..152`,
      );
      const display = `:${displayNum}`;
      clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5i3-${displayNum}-`);
      fs.mkdirSync(path.dirname(WORKTREE_SCREENSHOT_PATH), { recursive: true });
      fs.mkdirSync(path.dirname(MAIN_REPO_SCREENSHOT_PATH), { recursive: true });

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

      xvfb = spawn("/usr/bin/Xvfb", [display, "-screen", "0", "1440x900x24", "-nolisten", "tcp"], {
        stdio: "ignore",
      });
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        5_000,
        50,
        `Xvfb socket ${display}`,
      );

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
          } catch {
            // Wait for window map
          }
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
      } catch {
        // Ignore raw Xvfb focus warning
      }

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
          } catch {
            // Ignore
          }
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
            } catch {
              // Ignore
            }
            await sleep(350);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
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
          const reqs = service!.httpServer.getRecordedRequests().slice(recordedOffset);
          const hasPoll200 = reqs.some((r) => r.url.startsWith("/auth/poll") && r.statusCode === 200);
          const hasListAgents = reqs.some(
            (r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200,
          );
          return hasPoll200 && hasListAgents;
        },
        15_000,
        120,
        "Grok Bot 1.17.0 post-login ListGrokBotAgents hydration",
      );

      await sleep(2400);

      // Focus main Electron window and click main conversation background to guarantee X11 key routing
      let mainWin = winId;
      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        if (ids.length > 0) {
          mainWin = ids[ids.length - 1]!;
        }
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      } catch {
        // Ignore
      }

      // Click neutral area inside main chat header/pane to give Chromium document keyboard focus
      execFileSync(
        "/usr/bin/xdotool",
        ["mousemove", "780", "220", "click", "1"],
        { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
      );
      await sleep(350);

      const searchTraceStart = service.httpServer.getRecordedRequests().length;

      const countClientSearchRpcs = (): number =>
        service!.httpServer
          .getRecordedRequests()
          .slice(searchTraceStart)
          .filter(
            (r) =>
              r.url.includes("SearchGrokBotTranscripts") &&
              r.statusCode === 200,
          ).length;

      // Open Command Palette via Ctrl+K and type "zephyr" (500ms debounce -> triggers MESSAGES + FILES RPCs)
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          execFileSync(
            "/usr/bin/xdotool",
            ["mousemove", "780", "220", "click", "1"],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
          await sleep(200);
          execFileSync("/usr/bin/xdotool", ["key", "--clearmodifiers", "Escape"], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
          await sleep(250);
        }

        execFileSync("/usr/bin/xdotool", ["key", "--clearmodifiers", "ctrl+k"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });
        await sleep(500);

        execFileSync("/usr/bin/xdotool", ["type", "--delay", "45", "zephyr"], {
          env: { ...process.env, DISPLAY: display },
          stdio: "ignore",
        });

        try {
          await waitFor(
            () => countClientSearchRpcs() >= 2,
            3_500,
            80,
            "client Ctrl+K SearchGrokBotTranscripts (MESSAGES + FILES) 200 responses",
          );
          break;
        } catch (err) {
          if (attempt === 1) {
            throw err;
          }
        }
      }

      // Allow React highlight spans (`sand-xzm5a7`) and HTTP PNG attachment tile to finish painting
      await sleep(1300);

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

      assert.equal(fs.existsSync(WORKTREE_SCREENSHOT_PATH), true);
      const stat = fs.statSync(WORKTREE_SCREENSHOT_PATH);
      assert.ok(
        stat.size > 35 * 1024,
        `Expected non-trivial Grok Bot 1.17.0 Ctrl+K search PNG > 35KB, got ${stat.size} bytes`,
      );

      // Copy screenshot identically to main OpenGrokBotService repo artifacts directory
      fs.copyFileSync(WORKTREE_SCREENSHOT_PATH, MAIN_REPO_SCREENSHOT_PATH);
      assert.equal(fs.existsSync(MAIN_REPO_SCREENSHOT_PATH), true);

      const searchRpcs = service.httpServer
        .getRecordedRequests()
        .slice(searchTraceStart)
        .filter((r) => r.url.includes("SearchGrokBotTranscripts"));
      assert.ok(
        searchRpcs.length >= 2 && searchRpcs.every((r) => r.statusCode === 200),
        `Expected >= 2 HTTP 200 SearchGrokBotTranscripts RPCs from real Grok Bot 1.17.0 client, got ${JSON.stringify(searchRpcs)}`,
      );

      const server5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500);
      assert.deepEqual(
        server5xx,
        [],
        `Real Grok Bot 1.17.0 client hit unexpected 5xx errors: ${JSON.stringify(server5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {
          // Ignore
        }
      }
      fts?.close();
      if (service) {
        await service.shutdown();
      }
      await new Promise<void>((resolve) => auxServer.close(() => resolve()));
      await sleep(200);
      if (clientTmp) {
        fs.rmSync(clientTmp, { recursive: true, force: true });
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
