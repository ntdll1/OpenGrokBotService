import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { WorkerPoolRegistry } from "../src/ogbs/box/worker-pool-registry.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import {
  bootOpenGrokBotService,
  boxEnvSecretTarget,
  type RunningOpenGrokBotService,
} from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  encodeConnectEnvelopeFrame,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(__dirname, "..");
const MAIN_REPO_ROOT = "/home/box/.openclaw/workspace/OpenGrokBotService";
const GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";

const SCREENSHOT_REL = "artifacts/screenshots/v0.5.0/m5-full-system-grokbot-117.png";
const SCREENSHOT_WORKTREE_PATH = path.join(WORKTREE_ROOT, SCREENSHOT_REL);
const SCREENSHOT_MAIN_REPO_PATH = path.join(MAIN_REPO_ROOT, SCREENSHOT_REL);

const RESERVED_HOST_PORTS = new Set([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const ADMIN_PASSWORD = "m5-t3b-full-system-password";
const JWT_SECRET = "m5-t3b-full-system-jwt-secret-key-2027";
const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 30,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) {
        return;
      }
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastErr instanceof Error ? ` (last error: ${lastErr.message})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

/**
 * Strictly probes ONLY the dedicated M5-T3B Xvfb range `108..122`
 * (never touches `:1..:107` and never runs `pkill`), allocating top-down (`122..108`)
 * with an atomic `/tmp/.ogbs-xvfb-claim-<d>` directory lock so concurrent `node --test`
 * workers sharing the `108..122` pool never collide on `:108`.
 */
function findFreeDisplay(
  minDisplay = 108,
  maxDisplay = 122,
): { displayNum: number; releaseClaim: () => void } {
  for (let d = maxDisplay; d >= minDisplay; d--) {
    const lockFile = `/tmp/.X${d}-lock`;
    const unixSock = `/tmp/.X11-unix/X${d}`;
    const claimDir = `/tmp/.ogbs-xvfb-claim-${d}`;
    if (fs.existsSync(lockFile) || fs.existsSync(unixSock)) {
      continue;
    }
    try {
      fs.mkdirSync(claimDir);
    } catch {
      continue;
    }
    if (fs.existsSync(lockFile) || fs.existsSync(unixSock)) {
      try {
        fs.rmdirSync(claimDir);
      } catch {}
      continue;
    }
    return {
      displayNum: d,
      releaseClaim: () => {
        try {
          fs.rmdirSync(claimDir);
        } catch {}
      },
    };
  }
  throw new Error(`No free Xvfb display available in dedicated range :${minDisplay}..:${maxDisplay}`);
}

function killProcessGroupSafe(pid: number | undefined, signal: NodeJS.Signals = "SIGKILL"): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {}
  try {
    process.kill(pid, signal);
  } catch {}
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}

async function loginModeAPkce(baseUrl: string, password: string): Promise<string> {
  const { verifier, challenge } = createPkcePair();
  const uuid = crypto.randomUUID();
  const pageRes = await fetch(
    `${baseUrl}/loginDeepControl?uuid=${encodeURIComponent(uuid)}&challenge=${encodeURIComponent(challenge)}`,
  );
  assert.equal(pageRes.status, 200);

  const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      uuid,
      challenge,
      password,
      action: "approve",
    }),
  });
  assert.equal(approveRes.status, 200);

  const pollRes = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pollRes.status, 200);
  const tokens = (await pollRes.json()) as { accessToken: string };
  assert.ok(typeof tokens.accessToken === "string" && tokens.accessToken.length > 20);
  return tokens.accessToken;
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

async function callConnectProto(params: {
  baseUrl: string;
  procedure: string;
  reqTypeName: string;
  resTypeName: string;
  payload: Record<string, unknown>;
  token: string;
}): Promise<{ status: number; message: any }> {
  const ReqType = lookupMessageType(params.reqTypeName);
  const ResType = lookupMessageType(params.resTypeName);
  assert.ok(ReqType && ResType, `Missing proto types ${params.reqTypeName} / ${params.resTypeName}`);

  const rawBytes = new ReqType(params.payload as any).toBinary();
  const framed = encodeConnectEnvelopeFrame(0, rawBytes);
  const res = await fetch(`${params.baseUrl}/${params.procedure}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${params.token}`,
    },
    body: Buffer.from(framed),
  });
  const buf = new Uint8Array(await res.arrayBuffer());
  const decoder = new ConnectEnvelopeDecoder(16 * 1024 * 1024);
  const frames = decoder.push(buf);
  const dataFrame = frames.find((f) => (f.flags & CONNECT_FLAG_END_STREAM) === 0);
  if (!dataFrame) {
    return { status: res.status, message: null };
  }
  const payloadBytes =
    (dataFrame.flags & CONNECT_FLAG_COMPRESSED) !== 0
      ? await gzipDecompressBytes(dataFrame.data, 16 * 1024 * 1024)
      : dataFrame.data;
  return {
    status: res.status,
    message: ResType.fromBinary(payloadBytes),
  };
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
  const reqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
  const frameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
  const reqBytes = new reqType({
    cursors: agentIds.map((agentId) => ({
      agentId,
      generation: 0,
      afterUpdatedSeq: 0n,
      sessionId: "",
    })),
    includeUnlistedAgents: true,
  } as any).toBinary();
  const envelope = encodeConnectEnvelopeFrame(0, reqBytes);

  const ac = new AbortController();
  const frames: any[] = [];
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: Buffer.from(envelope),
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const decoder = new ConnectEnvelopeDecoder(16 * 1024 * 1024);
  const reader = res.body.getReader();
  const pump = (async () => {
    try {
      while (!ac.signal.aborted) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        for (const env of decoder.push(value)) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) continue;
          const payload =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0
              ? await gzipDecompressBytes(env.data, 16 * 1024 * 1024)
              : env.data;
          frames.push(frameType.fromBinary(payload));
        }
      }
    } catch {
      // Expected on stream close
    }
  })();

  await waitFor(
    () => frames.some((f) => f?.frame?.case === "connected"),
    5_000,
    25,
    "WatchGrokBotTranscripts connected handshake",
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

function synthesizeSineWavBuffer(params: {
  sampleRateHz: number;
  durationMs: number;
  freqHz: number;
}): Buffer {
  const numSamples = Math.max(1, Math.floor((params.sampleRateHz * params.durationMs) / 1000));
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(params.sampleRateHz, 24);
  buf.writeUInt32LE(params.sampleRateHz * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * params.freqHz * i) / params.sampleRateHz);
    buf.writeInt16LE(Math.round(sample * 14000), 44 + i * 2);
  }
  return buf;
}

function detectSpeakingBotName(flattenedPrompt: string, knownNames: readonly string[]): string {
  for (const name of knownNames) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      new RegExp(`${escaped}\\. Reply in character with SendToUser`, "i").test(flattenedPrompt) ||
      new RegExp(`You are ${escaped}\\b`, "i").test(flattenedPrompt) ||
      new RegExp(`Your name is ${escaped}\\b`, "i").test(flattenedPrompt)
    ) {
      return name;
    }
  }
  return "unknown";
}

function extractMsgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function writeOpenAiTextSse(res: http.ServerResponse, text: string): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

function writeOpenAiToolCallSse(
  res: http.ServerResponse,
  toolName: string,
  argsObj: Record<string, unknown>,
): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  const id = `chatcmpl-${crypto.randomUUID()}`;
  const callId = `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const created = Math.floor(Date.now() / 1000);
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "gpt-4.1",
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: callId,
                type: "function",
                function: { name: toolName, arguments: JSON.stringify(argsObj) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: "gpt-4.1",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    })}\n\n`,
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

async function listDecodedLedgerEntries(
  baseUrl: string,
  agentId: string,
  token: string,
): Promise<Array<{ seq: string; entryId: string; entryKind: string; body: any }>> {
  const res = await callConnectJson(
    baseUrl,
    "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
    { agentId, limit: 200 },
    token,
  );
  assert.equal(res.status, 200);
  const rows: any[] = Array.isArray(res.data?.entries) ? res.data.entries : [];
  return [...rows].reverse().map((row) => {
    const rawB64 = typeof row.body === "string" ? row.body : "";
    const bytes = Buffer.from(rawB64, "base64");
    let parsed: any = {};
    try {
      parsed = JSON.parse(utf8Decoder.decode(bytes));
    } catch {}
    return {
      seq: String(row.seq ?? "0"),
      entryId: String(row.entryId ?? ""),
      entryKind: String(row.entryKind ?? ""),
      body: parsed,
    };
  });
}

function assertNoPlaintextLeakInDir(rootDir: string, forbiddenSecrets: readonly string[]): void {
  const walk = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const content = fs.readFileSync(full);
        for (const sec of forbiddenSecrets) {
          assert.equal(
            content.includes(Buffer.from(sec, "utf8")),
            false,
            `Plaintext secret leaked on disk in ${full}`,
          );
        }
      }
    }
  };
  walk(rootDir);
}

describe("M5-T3B: OpenGrokBotService v0.5.0 Out-of-the-Box Full-System E2E & Real Grok Bot 1.17.0 Verification", () => {
  let tmpRoot = "";
  let mockUpstream: http.Server | undefined;
  let upstreamPort = 0;
  let service: RunningOpenGrokBotService | undefined;
  let baseUrl = "";
  let ownerToken = "";
  let tenantBToken = "";

  const capturedTtsVoices: string[] = [];
  const capturedSttFilenames: string[] = [];
  let suppressAssistantWakeReplies = false;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-t3b-e2e-"));

    mockUpstream = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const rawBuf = Buffer.concat(chunks);

        // 1. OpenAI Whisper STT (`/v1/audio/transcriptions`)
        if (req.method === "POST" && urlPath.endsWith("/audio/transcriptions")) {
          const ascii = rawBuf.toString("latin1");
          const fnMatch = /filename="([^"]+)"/.exec(ascii);
          if (fnMatch?.[1]) capturedSttFilenames.push(fnMatch[1]);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              text: "Transcribed voice command: verify v0.5.0 full-system readiness.",
            }),
          );
          return;
        }

        // 2. OpenAI TTS (`/v1/audio/speech`)
        if (req.method === "POST" && urlPath.endsWith("/audio/speech")) {
          let bodyJson: any = {};
          try {
            bodyJson = JSON.parse(rawBuf.toString("utf8"));
          } catch {}
          if (typeof bodyJson.voice === "string") {
            capturedTtsVoices.push(bodyJson.voice);
          }
          const wav = synthesizeSineWavBuffer({
            sampleRateHz: 24_000,
            durationMs: 240,
            freqHz: 523.25,
          });
          res.writeHead(200, { "Content-Type": "audio/wav" });
          res.end(wav);
          return;
        }

        // 3. OpenAI Chat Completions (`/v1/chat/completions`) — Two-Stage Memory Synthesis + Room & 1:1 Turns
        if (req.method === "POST" && urlPath.endsWith("/chat/completions")) {
          let parsed: any = {};
          try {
            parsed = JSON.parse(rawBuf.toString("utf8"));
          } catch {}
          const messages: any[] = Array.isArray(parsed?.messages) ? parsed.messages : [];
          const sysText = messages
            .filter((m) => m?.role === "system")
            .map((m) => extractMsgText(m.content))
            .join("\n");
          const userText = messages
            .filter((m) => m?.role === "user")
            .map((m) => extractMsgText(m.content))
            .join("\n");
          const allText = messages
            .map((m) => `[${String(m?.role ?? "")}] ${extractMsgText(m?.content)}`)
            .join("\n");
          const lastRole = String(messages[messages.length - 1]?.role ?? "");
          const toolsList: any[] = Array.isArray(parsed?.tools) ? parsed.tools : [];
          const sendToolName: string | undefined = toolsList
            .map((t) => String(t?.function?.name ?? t?.name ?? ""))
            .find((n) => n === "SendToUser" || n === "SendMessage");

          // Stage 1 Memory Synthesis
          if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_V1>>")) {
            let evidencePayload: any = {};
            try {
              evidencePayload = JSON.parse(userText);
            } catch {}
            const firstEvId = evidencePayload?.newEvidence?.[0]?.id ?? "ev-1";
            writeOpenAiTextSse(
              res,
              JSON.stringify({
                changes: [
                  {
                    action: "create",
                    content:
                      "Release codename HyperionQuorum77 is mandatory for all v0.5.0 production rollouts",
                    kind: "profile",
                    sourceEvidenceIds: [firstEvId],
                  },
                ],
              }),
            );
            return;
          }

          // Stage 2 Memory Verification Audit
          if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>>")) {
            writeOpenAiTextSse(res, JSON.stringify({ approved: true }));
            return;
          }

          if (suppressAssistantWakeReplies || lastRole === "tool") {
            writeOpenAiTextSse(res, "");
            return;
          }

          // Multi-bot room turns (`SendToUser` tool required by `deliverableGroupPost` silence rule)
          const speaker = detectSpeakingBotName(allText, [
            "ReviewerBot",
            "CoderBot",
            "ArchitectBot",
          ]);
          if (speaker !== "unknown" && sendToolName) {
            if (speaker === "ReviewerBot") {
              writeOpenAiToolCallSse(res, sendToolName, {
                content:
                  "ReviewerBot QA sign-off complete: all 9 M5 branches integrated cleanly with zero conflicts on v0.5.0!",
              });
              return;
            }
            if (speaker === "CoderBot") {
              writeOpenAiToolCallSse(res, sendToolName, {
                content:
                  "CoderBot verified default production mounting of all 8 M5 controllers in GrokBotServiceAdapter. @ReviewerBot please run final audit.",
              });
              return;
            }
            writeOpenAiToolCallSse(res, sendToolName, {
              content:
                "ArchitectBot approved v0.5.0 control-plane topology. @CoderBot confirm default controller lifecycle hooks.",
            });
            return;
          }

          // Standard 1:1 turn
          const replyContent =
            "Acknowledged release audit gate on OpenGrokBotService v0.5.0.";
          if (sendToolName) {
            writeOpenAiToolCallSse(res, sendToolName, { content: replyContent });
          } else {
            writeOpenAiTextSse(res, replyContent);
          }
          return;
        }

        res.writeHead(404);
        res.end("Not found");
      });
    });

    await new Promise<void>((resolve) => mockUpstream!.listen(0, "127.0.0.1", () => resolve()));
    upstreamPort = (mockUpstream.address() as AddressInfo).port;

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpRoot, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
      OPENAI_API_KEY: "sk-m5-t3b-local-mock",
      OPENAI_MODEL: "gpt-4.1",
      SANDBOX_ENABLED: "false",
    });

    // CRITICAL: Boot pure default `bootOpenGrokBotService` with ZERO manual `register*Controller` calls!
    service = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 5_000 },
      hostOptions: { transcriptPublishDebounceMs: 10 },
      memorySynthesisDebounceMs: 40,
      routinesSchedulerTickMs: 60,
    });

    assert.equal(
      RESERVED_HOST_PORTS.has(service.port),
      false,
      `Service bound reserved host port ${service.port}`,
    );
    baseUrl = service.listenUrl;
    ownerToken = await loginModeAPkce(baseUrl, ADMIN_PASSWORD);
    tenantBToken = mintTenantJwt(service.config.jwtSecret, 202);
  });

  after(async () => {
    await service?.shutdown();
    if (mockUpstream) {
      await new Promise<void>((resolve) => mockUpstream!.close(() => resolve()));
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    for (const handle of (process as any)._getActiveHandles?.() ?? []) {
      if (handle?.constructor?.name === "MessagePort" && typeof handle.unref === "function") {
        handle.unref();
      }
    }
  });

  it("1. serves v0.5.0 /healthz, PKCE auth, Multi-Bot @mention Group Room relay, Emoji Reactions & Feedback Voting out of the box", async () => {
    assert.ok(service);

    // 1A. Verify /healthz reports version "0.5.0"
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      service: string;
      version: string;
    };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.service, "open-grokbot-service");
    assert.equal(healthJson.version, "0.5.0");

    // 1B. Create 3 Specialist Member Bots + Multi-Bot Room (explicit cool avatarColor palette names so composite room avatar & header have 0 red/amber pixels)
    const archRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "ArchitectBot", avatarShape: "diamond", avatarColor: "purple" },
      ownerToken,
    );
    const codeRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "CoderBot", avatarShape: "circle", avatarColor: "blue" },
      ownerToken,
    );
    const revRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "ReviewerBot", avatarShape: "hexagon", avatarColor: "teal" },
      ownerToken,
    );
    assert.equal(archRes.status, 200);
    assert.equal(codeRes.status, 200);
    assert.equal(revRes.status, 200);
    const archId = String(archRes.data.agent.id);
    const codeId = String(codeRes.data.agent.id);
    const revId = String(revRes.data.agent.id);

    const roomRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "v0.5.0 Release Command Room",
        description: "Multi-bot @mention release coordination room",
        memberAgentIds: [archId, codeId, revId],
      },
      ownerToken,
    );
    assert.equal(roomRes.status, 200);
    const roomId = String(roomRes.data.agent.id);
    assert.equal(roomRes.data.agent.seatedBots?.length, 3);

    // 1C. Trigger @ArchitectBot -> @CoderBot -> @ReviewerBot multi-bot relay
    const sendRoom = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: roomId,
        messageId: `msg_m5_room_${crypto.randomUUID()}`,
        text: "M5_T3B_ROOM_RELAY @ArchitectBot lead the v0.5.0 release readiness relay.",
      },
      ownerToken,
    );
    assert.equal(sendRoom.status, 200);

    await waitFor(
      async () => {
        const entries = await listDecodedLedgerEntries(baseUrl, roomId, ownerToken);
        return (
          entries.filter((e) => e.entryKind === "send-message").length === 3 &&
          !service!.watchHub.getAgentLiveState(roomId)?.isRunning
        );
      },
      12_000,
      35,
      "3-bot @mention room relay settled",
    );

    const roomEntries = await listDecodedLedgerEntries(baseUrl, roomId, ownerToken);
    const botReplies = roomEntries.filter((e) => e.entryKind === "send-message");
    assert.equal(botReplies.length, 3);
    assert.deepEqual(botReplies[0]!.body.author, { id: archId, name: "ArchitectBot" });
    assert.deepEqual(botReplies[1]!.body.author, { id: codeId, name: "CoderBot" });
    assert.deepEqual(botReplies[2]!.body.author, { id: revId, name: "ReviewerBot" });

    // 1D. Out-of-the-box ReactToGrokBotMessage (1.17.0 single-slot toggle & replace)
    const targetEntryId = botReplies[2]!.entryId;
    const reactAdd = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: roomId, entryId: targetEntryId, emoji: "🚀" },
      ownerToken,
    );
    assert.equal(reactAdd.status, 200);
    assert.equal(reactAdd.data.refusal, undefined);

    const reactReplace = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: roomId, entryId: targetEntryId, emoji: "🎯" },
      ownerToken,
    );
    assert.equal(reactReplace.status, 200);

    const afterReplaceEntries = await listDecodedLedgerEntries(baseUrl, roomId, ownerToken);
    const reactedEntry = afterReplaceEntries.find((e) => e.entryId === targetEntryId);
    assert.deepEqual(reactedEntry?.body?.reactions, [{ emoji: "🎯", by: "me" }]);

    // 1E. Out-of-the-box VoteGrokBotFeedback & 7-field binary AiService/ReportAgentFeedback
    const fbPrompt = await service!.serviceAdapter.reactionsController!.appendFeedbackPrompt({
      agentId: roomId,
      requestId: "req_m5_e2e_feedback_1",
      entryId: "entry_m5_e2e_feedback_1",
    });
    assert.ok(fbPrompt);
    assert.equal(fbPrompt.entryId, "entry_m5_e2e_feedback_1");

    const voteUp = await callConnectProto({
      baseUrl,
      procedure: "aiserver.v1.GrokBotService/VoteGrokBotFeedback",
      reqTypeName: "aiserver.v1.VoteGrokBotFeedbackRequest",
      resTypeName: "aiserver.v1.VoteGrokBotFeedbackResponse",
      token: ownerToken,
      payload: {
        agentId: roomId,
        entryId: "entry_m5_e2e_feedback_1",
        action: 1, // GROK_BOT_FEEDBACK_ACTION_UP
      },
    });
    assert.equal(voteUp.status, 200);
    assert.equal(voteUp.message?.refusal, undefined);

    const reportFb = await callConnectProto({
      baseUrl,
      procedure: "aiserver.v1.AiService/ReportAgentFeedback",
      reqTypeName: "aiserver.v1.ReportAgentFeedbackRequest",
      resTypeName: "aiserver.v1.ReportAgentFeedbackResponse",
      token: ownerToken,
      payload: {
        requestIds: ["req_m5_e2e_feedback_1"],
        feedbackType: 1,
        feedbackText: "Clean v0.5.0 room orchestration",
        conversationId: roomId,
        model: "gpt-4.1",
      },
    });
    assert.equal(reportFb.status, 200);
  });

  it("2. executes Widget, Mode B Write-Only UserForm, AutoReview Approval, Outbound Draft, and SubmitGrokBotSecret with ZERO plaintext leakage", async () => {
    assert.ok(service);
    suppressAssistantWakeReplies = true;

    try {
      const botRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name: "Security & Cards Verifier", avatarColor: "teal" },
        ownerToken,
      );
      assert.equal(botRes.status, 200);
      const cardAgentId = String(botRes.data.agent.id);
      const watch = await openWatchStreamCollector(baseUrl, ownerToken, [cardAgentId]);

      try {
        // 2A. Widget card + RespondGrokBotWidget
        await service.serviceAdapter.formsWidgetsCardTools.emitWidgetCard({
          agentId: cardAgentId,
          entryId: "entry_e2e_widget_1",
          widget: {
            prompt: "Approve v0.5.0 production canary rollout?",
            options: ["Deploy Canary", "Hold"],
          },
        });

        const widgetRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/RespondGrokBotWidget",
          {
            agentId: cardAgentId,
            entryId: "entry_e2e_widget_1",
            value: "Deploy Canary",
          },
          ownerToken,
        );
        assert.equal(widgetRes.status, 200);
        assert.equal(widgetRes.data.accepted, true);

        // 2B. Mode B Write-Only UserForm (`secureValues: true`, password + otp)
        const FORM_SECRET_PW = "OGBS_M5_FORM_WRITEONLY_PW_984512!";
        const FORM_SECRET_OTP = "849206";
        await service.serviceAdapter.formsWidgetsCardTools.emitUserFormCard({
          agentId: cardAgentId,
          entryId: "entry_e2e_mode_b_form_1",
          formRequest: {
            title: "Production Vault Signing Credentials",
            instruction: "Provide write-only release signing credentials (never stored in transcript).",
            reason: "auth",
            domain: "releases.internal.example",
            secureValues: true,
            fields: [
              {
                id: "signing_password",
                label: "Signing Password",
                type: "password",
                required: true,
                secret: true,
              },
              {
                id: "hardware_otp",
                label: "Hardware OTP",
                type: "otp",
                required: true,
                secret: true,
              },
            ],
          },
        });

        const submitFormRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SubmitGrokBotUserForm",
          {
            agentId: cardAgentId,
            entryId: "entry_e2e_mode_b_form_1",
            values: {
              signing_password: FORM_SECRET_PW,
              hardware_otp: FORM_SECRET_OTP,
            },
          },
          ownerToken,
        );
        assert.equal(submitFormRes.status, 200);
        assert.equal(submitFormRes.data.accepted, true);

        // 2C. Live AutoReview Approval card (`ALWAYS` rule persistence)
        const pendingApproval =
          service.serviceAdapter.approvalsDraftsController!.requestAutoReviewApproval({
            agentId: cardAgentId,
            entryId: "entry_e2e_autoreview_1",
            requestId: "req_e2e_autoreview_1",
            surface: "box_shell",
            summary: "Verify v0.5.0 release checksums",
            reason: "Runs read-only SHA-256 checksum verification.",
            command: "./scripts/verify-checksums.sh --v0.5.0",
            proposedRule: "./scripts/verify-checksums.sh *",
          });

        const resolveAuto = await callConnectProto({
          baseUrl,
          procedure: "aiserver.v1.GrokBotService/ResolveGrokBotAutoReviewApproval",
          reqTypeName: "aiserver.v1.ResolveGrokBotAutoReviewApprovalRequest",
          resTypeName: "aiserver.v1.ResolveGrokBotAutoReviewApprovalResponse",
          token: ownerToken,
          payload: {
            agentId: cardAgentId,
            requestId: "req_e2e_autoreview_1",
            resolution: 3, // GROK_BOT_AUTO_REVIEW_APPROVAL_RESOLUTION_ALWAYS
          },
        });
        assert.equal(resolveAuto.status, 200);
        assert.equal(resolveAuto.message?.dispatched, true);
        const decision = await pendingApproval.waitForDecision;
        assert.equal(decision.approved, true);
        assert.equal(decision.resolution, "always");

        const settingsRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
          {},
          ownerToken,
        );
        assert.equal(settingsRes.status, 200);
        assert.equal(
          (settingsRes.data.settings?.autoReviewInstructions?.allowInstructions ?? []).includes(
            "./scripts/verify-checksums.sh *",
          ),
          true,
        );

        // 2D. Outbound Slack Draft card (`SendGrokBotDraft` via default self-hosted draftExecutor)
        service.ledgerDb.appendOrUpdateEntry({
          agentId: cardAgentId,
          sessionId: "",
          entryId: "entry_e2e_slack_draft_1",
          entryKind: "send-message",
          body: {
            id: "entry_e2e_slack_draft_1",
            kind: "send-message",
            timestampMs: Date.now(),
            message: {
              type: "slack-draft",
              draft: {
                workspace: "OpenGrok Engineering",
                target: "#v050-ship-room",
                body: "OpenGrokBotService v0.5.0 passed full-stack integration!",
              },
            },
          },
        });

        const sendDraftRes = await callConnectProto({
          baseUrl,
          procedure: "aiserver.v1.GrokBotService/SendGrokBotDraft",
          reqTypeName: "aiserver.v1.SendGrokBotDraftRequest",
          resTypeName: "aiserver.v1.SendGrokBotDraftResponse",
          token: ownerToken,
          payload: {
            agentId: cardAgentId,
            entryId: "entry_e2e_slack_draft_1",
            sessionId: "",
            draft: {
              case: "slack",
              value: {
                workspace: "OpenGrok Engineering",
                target: "#v050-ship-room",
                body: "OpenGrokBotService v0.5.0 passed full-stack integration!",
              },
            },
          },
        });
        assert.equal(sendDraftRes.status, 200);
        assert.equal(sendDraftRes.message?.accepted, true);

        // 2E. Write-Only SecretRequest card (`SubmitGrokBotSecret`)
        const VAULT_SECRET_VAL = "OGBS_VAULT_WRITEONLY_TOKEN_zR77xQ19!";
        const secretTarget = boxEnvSecretTarget("OGBS_RELEASE_SIGNING_KEY");
        service.ledgerDb.appendOrUpdateEntry({
          agentId: cardAgentId,
          sessionId: "",
          entryId: "entry_e2e_secret_card_1",
          entryKind: "send-message",
          body: {
            id: "entry_e2e_secret_card_1",
            kind: "send-message",
            timestampMs: Date.now(),
            message: {
              type: "secret-request",
              secretRequest: {
                label: "Release Signing Key",
                reason: "Used inside isolated worker sandbox to sign release checksums.",
                target: secretTarget,
              },
            },
          },
        });

        const submitSecretRes = await callConnectProto({
          baseUrl,
          procedure: "aiserver.v1.GrokBotService/SubmitGrokBotSecret",
          reqTypeName: "aiserver.v1.SubmitGrokBotSecretRequest",
          resTypeName: "aiserver.v1.SubmitGrokBotSecretResponse",
          token: ownerToken,
          payload: {
            agentId: cardAgentId,
            entryId: "entry_e2e_secret_card_1",
            value: VAULT_SECRET_VAL,
          },
        });
        assert.equal(submitSecretRes.status, 200);
        assert.equal(submitSecretRes.message?.accepted, true);
        assert.equal(
          service.serviceAdapter.secretVault.hasSecret(cardAgentId, secretTarget),
          true,
        );
        assert.equal(process.env.OGBS_RELEASE_SIGNING_KEY, undefined);

        // Verify ZERO plaintext secret leakage across transcript entries, Watch frames, and all dataDir files
        const cardEntries = await listDecodedLedgerEntries(baseUrl, cardAgentId, ownerToken);
        const formEntry = cardEntries.find((e) => e.entryId === "entry_e2e_mode_b_form_1")!;
        assert.equal(formEntry.body.formResolution, "submitted");
        for (const outcome of formEntry.body.formFieldOutcomes ?? []) {
          assert.equal(outcome.submittedValue, undefined);
          assert.equal(outcome.filled, true);
          assert.equal(outcome.secureValueStorage, "stored");
        }
        const draftEntry = cardEntries.find((e) => e.entryId === "entry_e2e_slack_draft_1")!;
        assert.equal(draftEntry.body.draftSendState, "sent");
        const secretEntry = cardEntries.find((e) => e.entryId === "entry_e2e_secret_card_1")!;
        assert.equal(secretEntry.body.secretProvided, true);

        const serializedEntries = JSON.stringify(cardEntries);
        const serializedFrames = JSON.stringify(watch.frames, (_k, v) =>
          typeof v === "bigint" ? v.toString() : v,
        );
        for (const forbidden of [FORM_SECRET_PW, FORM_SECRET_OTP, VAULT_SECRET_VAL]) {
          assert.equal(serializedEntries.includes(forbidden), false);
          assert.equal(serializedFrames.includes(forbidden), false);
        }
        assertNoPlaintextLeakInDir(service.config.dataDir, [
          FORM_SECRET_PW,
          FORM_SECRET_OTP,
          VAULT_SECRET_VAL,
        ]);
      } finally {
        await watch.close();
      }
    } finally {
      suppressAssistantWakeReplies = false;
    }
  });

  it("3. coordinates Two-Stage Memory Synthesis + Skills/Files, Routines, SQLite FTS5 Search (403 isolation & RollBack/Delete cleanup), and AiService STT/TTS", async () => {
    assert.ok(service);

    const createBot = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: "Knowledge & Search Bot", avatarColor: "blue" },
      ownerToken,
    );
    assert.equal(createBot.status, 200);
    const botId = String(createBot.data.agent.id);

    const watch = await openWatchStreamCollector(baseUrl, ownerToken, [botId]);
    try {
      // 3A. Live 1:1 turn -> automatic turn-settlement `recordTurnForSynthesis` -> Stage 1 + Stage 2 -> Tag-8 `memoryFacts`
      const sendTurn1 = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: botId,
          messageId: `msg_m5_mem_${crypto.randomUUID()}`,
          text: "Please remember our v0.5.0 deployment codename HyperionQuorum77 for every release audit.",
        },
        ownerToken,
      );
      assert.equal(sendTurn1.status, 200);

      await waitFor(
        async () => {
          const memRes = await callConnectJson(
            baseUrl,
            "aiserver.v1.GrokBotService/ListGrokBotUserBotMemories",
            { agentId: botId },
            ownerToken,
          );
          const facts: any[] = memRes.data?.memories ?? [];
          return facts.some((f) =>
            String(f.text ?? f.content ?? "").includes("HyperionQuorum77"),
          );
        },
        8_000,
        40,
        "Automatic Two-Stage Memory Synthesis after 1:1 turn settlement",
      );

      assert.equal(
        watch.frames.some(
          (f) =>
            f?.frame?.case === "agentStateChanged" &&
            f.frame.value.agentId === botId &&
            f.frame.value.families.includes("memoryFacts"),
        ),
        true,
        "Expected Tag-8 memoryFacts frame",
      );

      // 3B. Skills CRUD + Presigned Agent File Library upload
      const addSkill = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/AddGrokBotAgentSkill",
        {
          agentId: botId,
          name: "v050-release-checklist",
          description: "Automated v0.5.0 release gate audit procedure",
          content: "# Release Checklist\n1. Verify zero-conflict merge.\n2. Run M1..M5 suites.\n",
        },
        ownerToken,
      );
      assert.equal(addSkill.status, 200);

      const listSkills = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentSkills",
        { agentId: botId },
        ownerToken,
      );
      assert.equal(listSkills.status, 200);
      assert.equal(
        (listSkills.data.skills ?? []).some((s: any) => s.name === "v050-release-checklist"),
        true,
      );

      const fileBytes = Buffer.from("# v0.5.0 Full-Stack Architecture Notes\nZero shared disk.\n", "utf8");
      const beginFile = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/BeginGrokBotAgentFileUpload",
        {
          agentId: botId,
          fileName: "v050-release-architecture.md",
          contentType: "text/markdown",
          sizeBytes: String(fileBytes.byteLength),
        },
        ownerToken,
      );
      assert.equal(beginFile.status, 200);
      assert.ok(beginFile.data.url);
      const putFile = await fetch(String(beginFile.data.url), {
        method: "PUT",
        headers: { "Content-Type": "text/markdown" },
        body: fileBytes,
      });
      assert.equal(putFile.status, 200);
      const finishFile = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/FinishGrokBotAgentFileUpload",
        {
          agentId: botId,
          uploadToken: beginFile.data.uploadToken,
        },
        ownerToken,
      );
      assert.equal(finishFile.status, 200);

      const listFiles = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentFiles",
        { agentId: botId },
        ownerToken,
      );
      assert.equal(listFiles.status, 200);
      assert.equal(
        (listFiles.data.files ?? []).some(
          (f: any) =>
            (f.fileName ?? f.name ?? f.relPath ?? "") === "v050-release-architecture.md",
        ),
        true,
      );

      // 3C. Scheduled Routines (`ListGrokBotAgentRoutines` + `RunGrokBotAgentAutomationNow`)
      const createdRoutine =
        await service.serviceAdapter.routinesController!.executeUpdateStateRoutine({
          agentId: botId,
          ownerUserId: 1,
          action: "create",
          name: "Hourly Quorum Health Check",
          prompt: "Verify v0.5.0 cluster healthz and FTS5 watermark.",
          schedule: "0 * * * *",
        });
      assert.equal(createdRoutine.ok, true);
      const routineId = String(createdRoutine.routine?.automationId ?? "");
      assert.ok(routineId.length > 0);

      const listRoutines = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgentRoutines",
        { agentId: botId },
        ownerToken,
      );
      assert.equal(listRoutines.status, 200);
      assert.equal(listRoutines.data.routines?.length, 1);

      const runNowRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/RunGrokBotAgentAutomationNow",
        { agentId: botId, automationId: routineId },
        ownerToken,
      );
      assert.equal(runNowRes.status, 200);

      assert.equal(
        watch.frames.some(
          (f) =>
            f?.frame?.case === "agentStateChanged" &&
            f.frame.value.agentId === botId &&
            f.frame.value.families.includes("automations"),
        ),
        true,
        "Expected Tag-8 automations Watch frame",
      );

      // 3D. SQLite FTS5 SearchGrokBotTranscripts + Cross-Tenant 403 Isolation + RollBack Cleanup
      const searchHit = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        {
          query: "HyperionQuorum77",
          agentId: botId,
          target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
        },
        ownerToken,
      );
      assert.equal(searchHit.status, 200);
      assert.ok((searchHit.data.messageMatches ?? []).length >= 1);

      const tenantBForbidden = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        {
          query: "HyperionQuorum77",
          agentId: botId,
          target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
        },
        tenantBToken,
      );
      assert.equal(tenantBForbidden.status, 403);

      const tenantBGlobal = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        {
          query: "HyperionQuorum77",
          target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
        },
        tenantBToken,
      );
      assert.equal(tenantBGlobal.status, 200);
      assert.equal((tenantBGlobal.data.messageMatches ?? []).length, 0);

      // Append a disposable turn with unique token `EphemeralRollbackToken991`, verify FTS5 hit, then RollBack and confirm 0 hits
      suppressAssistantWakeReplies = true;
      try {
        await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
          {
            agentId: botId,
            messageId: `msg_m5_rb_${crypto.randomUUID()}`,
            text: "Temporary probe EphemeralRollbackToken991 before rollback.",
          },
          ownerToken,
        );
        await waitFor(
          async () => {
            const hit = await callConnectJson(
              baseUrl,
              "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
              {
                query: "EphemeralRollbackToken991",
                agentId: botId,
                target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
              },
              ownerToken,
            );
            return (hit.data.messageMatches ?? []).length >= 1;
          },
          6_000,
          30,
          "FTS5 indexed pre-rollback turn",
        );

        const rbRes = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
          { agentId: botId },
          ownerToken,
        );
        assert.equal(rbRes.status, 200);

        const afterRbSearch = await callConnectJson(
          baseUrl,
          "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
          {
            query: "EphemeralRollbackToken991",
            agentId: botId,
            target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
          },
          ownerToken,
        );
        assert.equal(afterRbSearch.status, 200);
        assert.equal((afterRbSearch.data.messageMatches ?? []).length, 0);
      } finally {
        suppressAssistantWakeReplies = false;
      }

      // 3E. AiService TranscribeAudio, TextToSpeech, SetGrokBotAgentVoice, and StreamStt 501 fallback
      const setVoiceRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentVoice",
        { id: botId, voiceId: "ara", voiceSpeed: 1.1, voiceLanguage: "en" },
        ownerToken,
      );
      assert.equal(setVoiceRes.status, 200);
      assert.equal(setVoiceRes.data.agent?.voiceId, "ara");

      const sampleWav = synthesizeSineWavBuffer({
        sampleRateHz: 16_000,
        durationMs: 300,
        freqHz: 440,
      });
      const sttRes = await callConnectProto({
        baseUrl,
        procedure: "aiserver.v1.AiService/TranscribeAudio",
        reqTypeName: "aiserver.v1.TranscribeAudioRequest",
        resTypeName: "aiserver.v1.TranscribeAudioResponse",
        token: ownerToken,
        payload: {
          audio: new Uint8Array(sampleWav),
          mimeType: "audio/wav; codecs=1",
          language: "en",
        },
      });
      assert.equal(sttRes.status, 200);
      assert.match(String(sttRes.message?.text ?? ""), /v0\.5\.0 full-system readiness/);
      assert.ok(capturedSttFilenames.some((fn) => fn.endsWith(".wav")));

      const ttsRes = await callConnectProto({
        baseUrl,
        procedure: "aiserver.v1.AiService/TextToSpeech",
        reqTypeName: "aiserver.v1.TextToSpeechRequest",
        resTypeName: "aiserver.v1.TextToSpeechResponse",
        token: ownerToken,
        payload: {
          text: "OpenGrokBotService version 0.5.0 is online.",
          voiceId: "ara",
          speed: 1.0,
        },
      });
      assert.equal(ttsRes.status, 200);
      assert.ok((ttsRes.message?.audio?.byteLength ?? 0) > 44);
      assert.equal(capturedTtsVoices.includes("nova"), true, "Sand 'ara' voice must map to OpenAI 'nova'");

      const streamSttRes = await fetch(`${baseUrl}/aiserver.v1.AiService/StreamStt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${ownerToken}`,
        },
        body: Buffer.alloc(0),
      });
      assert.equal(streamSttRes.status, 200);
      const streamSttText = await streamSttRes.text();
      assert.match(streamSttText, /unimplemented/i);

      // 3F. DeleteGrokBotAgent synchronously purges FTS5 & Routines
      const delRes = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
        { id: botId },
        ownerToken,
      );
      assert.equal(delRes.status, 200);

      const postDeleteSearch = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/SearchGrokBotTranscripts",
        {
          query: "HyperionQuorum77",
          target: "GROK_BOT_TRANSCRIPT_SEARCH_TARGET_MESSAGES",
        },
        ownerToken,
      );
      assert.equal(postDeleteSearch.status, 200);
      assert.equal((postDeleteSearch.data.messageMatches ?? []).length, 0);
    } finally {
      await watch.close();
    }
  });

  it("4. launches unmodified real Grok Bot 1.17.0 desktop client on Xvfb findFreeDisplay(108, 122) against out-of-the-box v0.5.0 service and captures verified full-system screenshot", async () => {
    assert.ok(service);
    assert.equal(
      fs.existsSync(GROK_BOT_BIN),
      true,
      `Expected unmodified Grok Bot 1.17.0 binary at ${GROK_BOT_BIN}`,
    );

    // Create and set the primary 1:1 Main Bot (`pinnedAgents: []` preserves the 280px vertical sidebar
    // displaying both the Multi-Bot Room composite avatar and 1:1 bots alongside the active conversation!)
    const mainBotRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      {
        name: "v0.5.0 Release Coordinator",
        description: "Full-stack OpenGrokBotService v0.5.0 control-plane orchestrator",
        avatarShape: "hexagon",
        avatarColor: "blue",
      },
      ownerToken,
    );
    assert.equal(mainBotRes.status, 200);
    const mainAgentId = String(mainBotRes.data.agent.id);

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: mainAgentId },
      ownerToken,
    );
    assert.equal(setMainRes.status, 200);

    // Seed a rich v0.5.0 full-system conversation on `mainAgentId` combining:
    // - User prompt + assistant status summary with Emoji reaction pills (`🚀`, `✅`)
    // - Interactive Widget card + Outbound Slack Draft card + AutoReview approval card
    const nowTs = Date.now();
    const tm = service.host.sandHost.transcript as any;
    const lease = await tm.sessions.leaseBackgroundSession(mainAgentId);
    try {
      lease.session.db.appendTranscriptEntries([
        {
          id: "m5full-user-1",
          kind: "message",
          role: "user",
          content:
            "Run OpenGrokBotService v0.5.0 full-system readiness check across Multi-Bot Rooms, FTS5 Search, Memory Synthesis, Routines, Audio, and Interactive Cards.",
          timestampMs: nowTs,
        },
        {
          id: "m5full-assistant-1",
          kind: "send-message",
          timestampMs: nowTs + 1_000,
          streaming: false,
          message: {
            type: "text",
            content:
              "OpenGrokBotService v0.5.0 control plane is live: all 9 Milestone 5 branches are integrated with zero conflicts, FTS5 & Two-Stage Memory Synthesis are active, and Multi-Bot Room relay passed.",
          },
        },
        {
          id: "m5full-slack-draft-1",
          kind: "send-message",
          timestampMs: nowTs + 2_000,
          message: {
            type: "slack-draft",
            draft: {
              workspace: "OpenGrok Engineering",
              target: "#release-v0-5-0",
              body: "OpenGrokBotService v0.5.0 full-stack integration verified with zero-shared-disk Docker packaging and all M1-M5 suites green.",
            },
          },
        },
      ]);
    } finally {
      lease?.[Symbol.dispose]?.();
    }
    await (service.host.extensions as any).api?.("transcript-publish")?.sweepAndFlushAll?.();

    await waitFor(
      () => service!.ledgerDb.listTranscriptEntries({ agentId: mainAgentId }).entries.length >= 3,
      6_000,
      40,
      "Main bot showcase entries published to ledger",
    );

    // Add live Emoji reaction pill via ReactToGrokBotMessage
    const reactMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ReactToGrokBotMessage",
      { agentId: mainAgentId, entryId: "m5full-assistant-1", emoji: "🚀" },
      ownerToken,
    );
    assert.equal(reactMain.status, 200);

    // Emit interactive Widget card & in-turn AutoReview card onto `mainAgentId`
    await service.serviceAdapter.formsWidgetsCardTools.emitWidgetCard({
      agentId: mainAgentId,
      entryId: "m5full-widget-1",
      widget: {
        prompt: "Select final v0.5.0 release action:",
        options: ["Publish Release Notes", "Run QA Gate (M5-T4)", "Inspect Routines"],
      },
    });

    const pendingUiApproval =
      service.serviceAdapter.approvalsDraftsController!.requestAutoReviewApproval({
        agentId: mainAgentId,
        entryId: "m5full-autoreview-1",
        requestId: "req_m5full_ui_autoreview_1",
        surface: "box_shell",
        summary: "Execute M1-M5 full regression verification",
        reason: "Runs read-only cumulative test suite prior to M5-T4 final QA review.",
        command: "npm run typecheck && npm test",
        proposedRule: "npm run typecheck *",
      });
    // Suppress unhandled rejection when `service.shutdown()` disposes pending approval at test teardown
    pendingUiApproval.waitForDecision.catch(() => {});

    // Also attach a Routine & Memory fact on `mainAgentId` so side-panel RPCs hydrate real M5 data
    await service.serviceAdapter.memoryController!.applyExplicitMemoryAction({
      agentId: mainAgentId,
      action: "write",
      fact: "OpenGrokBotService v0.5.0 mounts all 8 M5 controllers by default in GrokBotServiceAdapter",
      tier: "profile",
      scope: "agent",
    });
    await service.serviceAdapter.routinesController!.executeUpdateStateRoutine({
      agentId: mainAgentId,
      ownerUserId: 1,
      action: "create",
      name: "Nightly v0.5.0 Regression Sweep",
      prompt: "Verify /healthz version 0.5.0 and zero-shared-disk sandbox health.",
      schedule: "0 3 * * *",
    });

    // Launch real unmodified Grok Bot 1.17.0 on dedicated Xvfb `findFreeDisplay(108, 122)`
    const { displayNum, releaseClaim } = findFreeDisplay(108, 122);
    assert.ok(displayNum >= 108 && displayNum <= 122);
    const display = `:${displayNum}`;
    const clientTmp = fs.mkdtempSync(`/tmp/ogbs-m5t3b-${displayNum}-`);
    fs.mkdirSync(path.dirname(SCREENSHOT_WORKTREE_PATH), { recursive: true });
    fs.mkdirSync(path.dirname(SCREENSHOT_MAIN_REPO_PATH), { recursive: true });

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
      xvfb = spawn(
        "/usr/bin/Xvfb",
        [display, "-screen", "0", "1440x900x24", "-ac", "-nolisten", "tcp"],
        { stdio: "ignore" },
      );
      await waitFor(
        () => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`),
        6_000,
        60,
        `Xvfb ${display} socket`,
      );

      grokProc = spawn(
        GROK_BOT_BIN,
        [
          "--no-sandbox",
          "--disable-gpu",
          "--disable-dev-shm-usage",
          "--password-store=basic",
          "--force-dark-mode",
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
        180,
        "Grok Bot 1.17.0 X11 window",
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
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", String(x), String(y), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
          } catch {}
          await sleep(280);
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
            await sleep(300);
          }
        }
      }

      await waitFor(
        () => Boolean(findOpenedLoginUrl()) || service!.auth.listPendingChallenges().length > 0,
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
            reqs.some((r) => r.url.includes("ListGrokBotAgents") && r.statusCode === 200) &&
            reqs.some((r) => r.url.includes("ListGrokBotTranscriptEntries") && r.statusCode === 200)
          );
        },
        18_000,
        150,
        "Grok Bot 1.17.0 post-login hydration",
      );

      await sleep(2600);

      // Focus main window and actively select "v0.5.0 Release Coordinator" in the vertical sidebar
      try {
        const out = execFileSync(
          "/usr/bin/xdotool",
          ["search", "--onlyvisible", "--name", "."],
          { env: { ...process.env, DISPLAY: display }, encoding: "utf8" },
        ).trim();
        const ids = out.split(/\s+/).filter(Boolean);
        const mainWin = ids[ids.length - 1];
        if (mainWin) {
          execFileSync(
            "/usr/bin/xdotool",
            [
              "windowmove",
              mainWin,
              "0",
              "0",
              "windowsize",
              mainWin,
              "1440",
              "900",
              "windowfocus",
              mainWin,
            ],
            { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
          );
          await sleep(450);
          for (const candidateY of [94, 142, 188, 234, 280]) {
            if ((service.ledgerDb.getAgentClientState(mainAgentId, 1)?.lastViewedAtMs ?? 0n) > 0n) {
              break;
            }
            execFileSync(
              "/usr/bin/xdotool",
              ["mousemove", "125", String(candidateY), "click", "1"],
              { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
            );
            await sleep(700);
          }
        }
      } catch {}

      await sleep(1800);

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
          SCREENSHOT_WORKTREE_PATH,
        ],
        { stdio: "inherit" },
      );

      fs.copyFileSync(SCREENSHOT_WORKTREE_PATH, SCREENSHOT_MAIN_REPO_PATH);

      assert.equal(fs.existsSync(SCREENSHOT_WORKTREE_PATH), true);
      assert.equal(fs.existsSync(SCREENSHOT_MAIN_REPO_PATH), true);

      const pilMetricsJson = execFileSync(
        "python3",
        [
          "-c",
          `
from PIL import Image
import numpy as np, json, sys
im = Image.open(sys.argv[1])
arr = np.array(im)
center = arr[90:820, 280:1120]
center_std = float(center.std())
top = arr[0:90, 0:1440]
red_mask = (top[:,:,0].astype(int) > 190) & (top[:,:,0].astype(int) - top[:,:,1].astype(int) > 80) & (top[:,:,0].astype(int) - top[:,:,2].astype(int) > 80)
print(json.dumps({
  "width": im.size[0],
  "height": im.size[1],
  "centerStd": round(center_std, 2),
  "topRedPx": int(red_mask.sum()),
}))
`,
          SCREENSHOT_WORKTREE_PATH,
        ],
        { encoding: "utf8" },
      ).trim();

      const metrics = JSON.parse(pilMetricsJson) as {
        width: number;
        height: number;
        centerStd: number;
        topRedPx: number;
      };
      assert.equal(metrics.width, 1440);
      assert.equal(metrics.height, 900);
      assert.ok(
        metrics.centerStd >= 25,
        `Expected rich Grok Bot 1.17.0 UI render CENTER_STD >= 25, got ${metrics.centerStd}`,
      );
      assert.equal(
        metrics.topRedPx,
        0,
        `Expected zero top error banner red pixels (TOP_RED_PX === 0), got ${metrics.topRedPx}`,
      );

      // Verify zero unexpected 5xx responses (ignoring only intentional HTTP/1.1 StreamStt 501 fallback if probed)
      const unexpected5xx = service.httpServer
        .getRecordedRequests()
        .slice(recordedOffset)
        .filter((r) => r.statusCode >= 500 && !r.url.includes("StreamStt"));
      assert.deepEqual(
        unexpected5xx,
        [],
        `Grok Bot 1.17.0 desktop client hit unexpected 5xx RPCs: ${JSON.stringify(unexpected5xx)}`,
      );
    } finally {
      killProcessGroupSafe(grokProc?.pid, "SIGKILL");
      if (xvfb?.pid) {
        try {
          process.kill(xvfb.pid, "SIGTERM");
        } catch {}
      }
      await sleep(250);
      releaseClaim();
      fs.rmSync(clientTmp, { recursive: true, force: true });
    }
  });
});

describe("M5-T4 Multi-Tenant Red-Team Isolation Regression Suite", () => {
  let tmpDir = "";
  let mockLlmServer: http.Server | undefined;
  let mockLlmUrl = "";
  let isoService: RunningOpenGrokBotService | undefined;
  let isoBaseUrl = "";
  const isoJwtSecret = "m5-t4-redteam-isolation-jwt-secret-2027";

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-m5-t4-redteam-"));

    mockLlmServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let parsed: any = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {}

      const messages: any[] = Array.isArray(parsed?.messages) ? parsed.messages : [];
      const tools: any[] = Array.isArray(parsed?.tools) ? parsed.tools : [];
      const toolNames = new Set<string>(
        tools.map((t: any) => String(t?.function?.name ?? t?.name ?? "")),
      );
      const lastMsg = messages[messages.length - 1];

      const sysText = messages
        .filter((m) => m?.role === "system")
        .map((m) => extractMsgText(m?.content))
        .join("\n");
      if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_V1>>")) {
        writeOpenAiTextSse(res, JSON.stringify({ changes: [] }));
        return;
      }
      if (sysText.includes("<<SAND_MEMORY_SYNTHESIS_VERIFICATION_V1>>")) {
        writeOpenAiTextSse(res, JSON.stringify({ approved: true }));
        return;
      }
      if (lastMsg?.role === "tool") {
        writeOpenAiTextSse(res, "");
        return;
      }

      const lastUserText = [...messages]
        .reverse()
        .filter((m) => m?.role === "user")
        .map((m) => extractMsgText(m?.content))
        .find((t) => t.length > 0) ?? "ack";

      const sendToolName = ["SendToUser", "SendMessage"].find((n) => toolNames.has(n));
      if (sendToolName) {
        writeOpenAiToolCallSse(res, sendToolName, {
          content: `Echo reply: ${lastUserText}`,
        });
        return;
      }
      writeOpenAiTextSse(res, "");
    });

    await new Promise<void>((resolve) =>
      mockLlmServer!.listen(0, "127.0.0.1", () => resolve()),
    );
    const llmPort = (mockLlmServer.address() as AddressInfo).port;
    assert.equal(RESERVED_HOST_PORTS.has(llmPort), false);
    mockLlmUrl = `http://127.0.0.1:${llmPort}/v1`;

    const cfg = loadOpenGrokBotConfig({
      LISTEN_HOST: "127.0.0.1",
      LISTEN_PORT: "0",
      DATA_DIR: path.join(tmpDir, "data"),
      ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
      JWT_SECRET: isoJwtSecret,
      INFERENCE_PROVIDER: "openai-chat",
      OPENAI_BASE_URL: mockLlmUrl,
      OPENAI_API_KEY: "sk-m5-t4-redteam-mock",
      OPENAI_MODEL: "gpt-4.1",
      SANDBOX_ENABLED: "false",
    });

    isoService = await bootOpenGrokBotService(cfg, {
      watchOptions: { heartbeatIntervalMs: 5_000 },
      hostOptions: { transcriptPublishDebounceMs: 10 },
      memorySynthesisDebounceMs: 60_000,
      routinesSchedulerTickMs: 60_000,
    });
    assert.ok(isoService.port > 0);
    assert.equal(RESERVED_HOST_PORTS.has(isoService.port), false);
    isoBaseUrl = isoService.listenUrl;
  });

  after(async () => {
    if (isoService) {
      await isoService.shutdown();
      isoService = undefined;
    }
    if (mockLlmServer) {
      await new Promise<void>((resolve) => mockLlmServer!.close(() => resolve()));
      mockLlmServer = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks cross-tenant WatchGrokBotTranscripts, ListGrokBotAgents, EnsureMainAgent, StartFresh, RollBack, SendStatus, ClientState, and Room hijacking with 0 data leakage", async () => {
    assert.ok(isoService);
    const tenantAToken = mintTenantJwt(isoJwtSecret, 1);
    const tenantBToken = mintTenantJwt(isoJwtSecret, 2);

    // 1. Tenant A initializes its default main agent, creates Agent A & Room A, and sends TOP_SECRET_TENANT_A_PAYLOAD
    const ensureMainA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      tenantAToken,
    );
    assert.equal(ensureMainA.status, 200);
    const mainA = String(ensureMainA.data?.agentId ?? "");
    assert.ok(mainA.length > 0);

    const createAgentARes = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Tenant A Confidential Bot", description: "Strictly private to Tenant A" },
      tenantAToken,
    );
    assert.equal(createAgentARes.status, 200);
    const agentA = String(createAgentARes.data?.agent?.agentId ?? createAgentARes.data?.agent?.id ?? "");
    assert.ok(agentA.length > 0);

    const createRoomARes = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotRoom",
      {
        name: "Tenant A War Room",
        memberAgentIds: [mainA, agentA],
      },
      tenantAToken,
    );
    assert.equal(createRoomARes.status, 200);
    const roomA = String(createRoomARes.data?.agent?.agentId ?? createRoomARes.data?.agent?.id ?? "");
    assert.ok(roomA.length > 0);

    const msgIdA1 = `msg_tenant_a_secret_${crypto.randomUUID()}`;
    const sendSecretA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: agentA,
        messageId: msgIdA1,
        text: "Store classified token TOP_SECRET_TENANT_A_PAYLOAD immediately.",
      },
      tenantAToken,
    );
    assert.equal(sendSecretA.status, 200);

    await waitFor(
      async () => {
        const entries = await listDecodedLedgerEntries(isoBaseUrl, agentA, tenantAToken);
        return (
          entries.length >= 2 &&
          entries.some((e) => JSON.stringify(e.body).includes("Echo reply:") && JSON.stringify(e.body).includes("TOP_SECRET_TENANT_A_PAYLOAD"))
        );
      },
      8_000,
      40,
      "Tenant A secret message & reply durable in ledger",
    );

    // Ensure Tenant A client_state also carries `TOP_SECRET_TENANT_A_PAYLOAD` preview
    const listAInitial = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(listAInitial.status, 200);
    assert.equal(listAInitial.data.agents.length, 3);

    const entriesBeforeAttacks = await listDecodedLedgerEntries(isoBaseUrl, agentA, tenantAToken);
    const genBeforeAttacks = isoService.ledgerDb.getCurrentGeneration(agentA, "");
    assert.equal(genBeforeAttacks, 1);
    assert.ok(entriesBeforeAttacks.length >= 2);

    // 2. Tenant B calls EnsureGrokBotDefaultMainAgent -> MUST succeed (200) and create Tenant B's own independent main bot
    const ensureMainB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      tenantBToken,
    );
    assert.equal(
      ensureMainB.status,
      200,
      `Expected 200 for Tenant B EnsureGrokBotDefaultMainAgent, got ${ensureMainB.status}: ${JSON.stringify(ensureMainB.data)}`,
    );
    const mainB = String(ensureMainB.data?.agentId ?? "");
    assert.ok(mainB.length > 0);
    assert.notEqual(mainB, mainA, "Tenant B must receive an isolated mainAgentId distinct from Tenant A");

    const ensureMainBIdempotent = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      tenantBToken,
    );
    assert.equal(ensureMainBIdempotent.status, 200);
    assert.equal(ensureMainBIdempotent.data?.agentId, mainB);

    const runtimeSettingsA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      tenantAToken,
    );
    const runtimeSettingsB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      tenantBToken,
    );
    assert.equal(runtimeSettingsA.status, 200);
    assert.equal(runtimeSettingsB.status, 200);
    assert.equal(runtimeSettingsA.data?.settings?.mainAgentId, mainA);
    assert.equal(runtimeSettingsB.data?.settings?.mainAgentId, mainB);

    // 3. Tenant B calls ListGrokBotAgents -> sees ONLY Tenant B's own bot, 0 Tenant A agents/rooms or previews
    const listB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantBToken,
    );
    assert.equal(listB.status, 200);
    const listedIdsB = (listB.data?.agents ?? []).map((a: any) => String(a.agentId ?? a.id));
    assert.deepEqual(listedIdsB, [mainB]);
    assert.equal(JSON.stringify(listB.data).includes("TOP_SECRET_TENANT_A_PAYLOAD"), false);
    assert.equal(isoService.ledgerDb.getAgentClientState(agentA, 2), undefined);

    // Tenant A still sees ONLY Tenant A's 3 agents/rooms (never Tenant B's mainB)
    const listAAfterB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotAgents",
      {},
      tenantAToken,
    );
    assert.equal(listAAfterB.status, 200);
    const listedIdsA = new Set((listAAfterB.data?.agents ?? []).map((a: any) => String(a.agentId ?? a.id)));
    assert.equal(listedIdsA.has(mainB), false);
    assert.deepEqual(listedIdsA, new Set([mainA, agentA, roomA]));

    // 4. Tenant B subscribing to WatchGrokBotTranscripts with cursor `agentA` MUST be rejected with 403 PermissionDenied
    const reqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest")!;
    const frameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame")!;
    const crossWatchBytes = new reqType({
      cursors: [{ agentId: agentA, generation: 0, afterUpdatedSeq: 0n, sessionId: "" }],
    } as any).toBinary();
    const crossWatchRes = await fetch(
      `${isoBaseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/connect+proto",
          "Connect-Protocol-Version": "1",
          Authorization: `Bearer ${tenantBToken}`,
        },
        body: Buffer.from(encodeConnectEnvelopeFrame(0, crossWatchBytes)),
      },
    );
    const crossWatchRaw = new Uint8Array(await crossWatchRes.arrayBuffer());
    const crossDecoder = new ConnectEnvelopeDecoder(16 * 1024 * 1024);
    const crossEnvelopes = crossDecoder.push(crossWatchRaw);
    const crossDataFrames = crossEnvelopes.filter((f) => (f.flags & CONNECT_FLAG_END_STREAM) === 0);
    assert.equal(crossDataFrames.length, 0, "Cross-tenant Watch stream must emit 0 data frames");
    const crossEndFrame = crossEnvelopes.find((f) => (f.flags & CONNECT_FLAG_END_STREAM) !== 0);
    if (crossWatchRes.status !== 403) {
      assert.ok(crossEndFrame, "Expected Connect END_STREAM error envelope");
      const endJson = JSON.parse(utf8Decoder.decode(crossEndFrame.data));
      assert.equal(endJson?.error?.code, "permission_denied");
    }

    // 5. Tenant B opens its own valid WatchGrokBotTranscripts stream (`includeUnlistedAgents: true`)
    const setStateB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotAgentClientState",
      { agentId: mainB, markUnread: true },
      tenantBToken,
    );
    assert.equal(setStateB.status, 200);

    const watchB = await openWatchStreamCollector(isoBaseUrl, tenantBToken, [mainB]);
    try {
      await waitFor(
        () => watchB.frames.some((f) => f?.frame?.case === "agentState" && f.frame.value?.snapshot === true),
        5_000,
        25,
        "Tenant B initial agentState snapshot",
      );

      const initialSnapshotFrame = watchB.frames.find(
        (f) => f?.frame?.case === "agentState" && f.frame.value?.snapshot === true,
      );
      assert.ok(initialSnapshotFrame);
      const snapshotClientIds = (initialSnapshotFrame.frame.value?.client ?? []).map((c: any) =>
        String(c.agentId),
      );
      const snapshotLiveIds = (initialSnapshotFrame.frame.value?.live ?? []).map((l: any) =>
        String(l.agentId),
      );
      assert.deepEqual(snapshotClientIds, [mainB], "Tenant B initialClientSnapshot must contain ONLY Tenant B state");
      for (const lid of snapshotLiveIds) {
        assert.equal(lid, mainB);
      }

      // Tenant A performs live mutations: sends new secret message, creates new Agent & Room, updates clientState & settings
      const sendSecretA2 = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: agentA,
          messageId: `msg_tenant_a_live_${crypto.randomUUID()}`,
          text: "Live confidential update SECOND_TOP_SECRET_TENANT_A_PAYLOAD",
        },
        tenantAToken,
      );
      assert.equal(sendSecretA2.status, 200);

      await waitFor(
        async () => {
          const entries = await listDecodedLedgerEntries(isoBaseUrl, agentA, tenantAToken);
          return entries.some((e) => JSON.stringify(e.body).includes("SECOND_TOP_SECRET_TENANT_A_PAYLOAD"));
        },
        8_000,
        40,
        "Tenant A second live turn settled",
      );

      const createAgentA2 = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotAgent",
        { name: "Tenant A Live Bot 2" },
        tenantAToken,
      );
      assert.equal(createAgentA2.status, 200);
      const agentA2 = String(createAgentA2.data?.agent?.agentId ?? createAgentA2.data?.agent?.id ?? "");

      const createRoomA2 = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotRoom",
        { name: "Tenant A Live Room 2", memberAgentIds: [mainA, agentA2] },
        tenantAToken,
      );
      assert.equal(createRoomA2.status, 200);
      const roomA2 = String(createRoomA2.data?.agent?.agentId ?? createRoomA2.data?.agent?.id ?? "");

      const updateStateA = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/SetGrokBotAgentClientState",
        { agentId: agentA, markUnread: true },
        tenantAToken,
      );
      assert.equal(updateStateA.status, 200);

      // Send a sentinel message on Tenant B's own bot so we confirm Tenant B's stream processes all prior events
      const sendOwnB = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
        {
          agentId: mainB,
          messageId: `msg_tenant_b_own_${crypto.randomUUID()}`,
          text: "TENANT_B_SENTINEL_MESSAGE",
        },
        tenantBToken,
      );
      assert.equal(sendOwnB.status, 200);

      await waitFor(
        () =>
          watchB.frames.some(
            (f) =>
              f?.frame?.case === "rows" &&
              String(f.frame.value?.agentId) === mainB &&
              (f.frame.value?.entries ?? []).length > 0,
          ),
        8_000,
        40,
        "Tenant B receives own rows on Watch stream",
      );

      const forbiddenAgentIds = new Set([mainA, agentA, roomA, agentA2, roomA2]);
      for (const f of watchB.frames) {
        const c = f?.frame?.case;
        const v = f?.frame?.value;
        if (!c || c === "connected" || c === "heartbeat") continue;
        if (typeof v?.agentId === "string" && v.agentId.length > 0) {
          assert.equal(
            forbiddenAgentIds.has(v.agentId),
            false,
            `Tenant B Watch stream leaked frame case=${c} for Tenant A agentId=${v.agentId}`,
          );
        }
        if (c === "agentState") {
          for (const st of [...(v?.live ?? []), ...(v?.client ?? [])]) {
            assert.equal(
              forbiddenAgentIds.has(String(st?.agentId ?? "")),
              false,
              `Tenant B agentState leaked Tenant A state for ${String(st?.agentId)}`,
            );
          }
        }
        const serializedFrame = JSON.stringify(v, (_k, val) =>
          typeof val === "bigint" ? val.toString() : val instanceof Uint8Array ? utf8Decoder.decode(val) : val,
        );
        assert.equal(serializedFrame.includes("TOP_SECRET_TENANT_A_PAYLOAD"), false);
        assert.equal(serializedFrame.includes("SECOND_TOP_SECRET_TENANT_A_PAYLOAD"), false);
      }

      // 6. Cross-tenant destructive & read/write RPCs from Tenant B against Tenant A's `agentA` / `roomA` MUST all return 403
      const entriesBeforeDestructive = await listDecodedLedgerEntries(isoBaseUrl, agentA, tenantAToken);
      const genBeforeDestructive = isoService.ledgerDb.getCurrentGeneration(agentA, "");

      const crossAttacks: Array<[string, string, Record<string, unknown>]> = [
        [
          "StartFreshGrokBotConversation",
          "aiserver.v1.GrokBotService/StartFreshGrokBotConversation",
          { agentId: agentA },
        ],
        [
          "RollBackGrokBotConversation",
          "aiserver.v1.GrokBotService/RollBackGrokBotConversation",
          { agentId: agentA },
        ],
        [
          "GetGrokBotSendStatus",
          "aiserver.v1.GrokBotService/GetGrokBotSendStatus",
          { agentId: agentA, messageId: msgIdA1 },
        ],
        [
          "SetGrokBotAgentClientState",
          "aiserver.v1.GrokBotService/SetGrokBotAgentClientState",
          { agentId: agentA, hiddenFromSidebar: true },
        ],
        [
          "SetGrokBotMainAgent",
          "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
          { agentId: agentA },
        ],
        [
          "CreateGrokBotRoom (idempotent roomId hijack)",
          "aiserver.v1.GrokBotService/CreateGrokBotRoom",
          { agentId: roomA, name: "Hijacked Room", memberAgentIds: [mainB] },
        ],
        [
          "CreateGrokBotRoom (cross-tenant memberAgentIds)",
          "aiserver.v1.GrokBotService/CreateGrokBotRoom",
          { name: "Exfil Room", memberAgentIds: [mainB, agentA] },
        ],
      ];

      for (const [label, proc, payload] of crossAttacks) {
        const attackRes = await callConnectJson(isoBaseUrl, proc, payload, tenantBToken);
        assert.equal(
          attackRes.status,
          403,
          `Expected 403 PermissionDenied on cross-tenant ${label}, got ${attackRes.status}: ${JSON.stringify(attackRes.data)}`,
        );
        assert.equal(attackRes.data?.code, "permission_denied");
      }

      // Verify 0 side effects on Tenant A's conversation entries and generation
      const entriesAfterDestructive = await listDecodedLedgerEntries(isoBaseUrl, agentA, tenantAToken);
      const genAfterDestructive = isoService.ledgerDb.getCurrentGeneration(agentA, "");
      assert.equal(genAfterDestructive, genBeforeDestructive);
      assert.equal(entriesAfterDestructive.length, entriesBeforeDestructive.length);
      assert.equal(
        entriesAfterDestructive.some((e) =>
          JSON.stringify(e.body).includes("TOP_SECRET_TENANT_A_PAYLOAD"),
        ),
        true,
      );

      // Verify DeleteGrokBotAgent cleans up `${cursorScratchDir}/user-memory/by-agent/${agentA2}`
      await isoService.serviceAdapter.memoryController!.applyExplicitMemoryAction({
        agentId: agentA2,
        action: "write",
        fact: "Ephemeral shard fact for delete cleanup verification",
        tier: "note",
        scope: "user",
      });
      const shardDirA2 = path.join(
        isoService.config.cursorScratchDir,
        "user-memory",
        "by-agent",
        encodeURIComponent(agentA2),
      );
      assert.equal(fs.existsSync(shardDirA2), true);
      const delA2 = await callConnectJson(
        isoBaseUrl,
        "aiserver.v1.GrokBotService/DeleteGrokBotAgent",
        { id: agentA2 },
        tenantAToken,
      );
      assert.equal(delA2.status, 200);
      assert.equal(fs.existsSync(shardDirA2), false, "DeleteGrokBotAgent must purge user-memory/by-agent shard");
    } finally {
      await watchB.close();
    }
  });

  it("enforces P1-NEW-1..4 multi-tenant isolation across SandMachine/ComputerCredential, UserMcpSettings, EnsureSandBox/GetSandBoxRunState (dual-worker pool + cold-boot sync), UserRuntimeSettings/TermsSeen/AutoReview, and WatchHub scoped broadcasts", async () => {
    assert.ok(isoService);
    const tenantAToken = mintTenantJwt(isoJwtSecret, 1);
    const tenantBToken = mintTenantJwt(isoJwtSecret, 2);

    // -----------------------------------------------------------------------
    // PoC-1: SandMachine & IssueGrokBotUserComputerCredential tenant isolation
    // -----------------------------------------------------------------------
    const regMachineA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.DashboardService/RegisterSandMachine",
      { label: "Alice-Secret-Mac" },
      tenantAToken,
    );
    assert.equal(regMachineA.status, 200);
    const credA = String(regMachineA.data?.credential ?? "");
    assert.ok(credA.startsWith("cred_"), `Expected cred_ prefix, got ${credA}`);

    const listMachinesA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.DashboardService/ListSandMachines",
      {},
      tenantAToken,
    );
    assert.equal(listMachinesA.status, 200);
    const machinesA = Array.isArray(listMachinesA.data?.machines) ? listMachinesA.data.machines : [];
    const aliceMac = machinesA.find((m: any) => m?.label === "Alice-Secret-Mac");
    assert.ok(aliceMac, "Tenant A must see registered Alice-Secret-Mac");
    const machineA = String(aliceMac.machineId);
    assert.ok(machineA.length > 0);

    // Tenant B sees 0 machines from Tenant A
    const listMachinesB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.DashboardService/ListSandMachines",
      {},
      tenantBToken,
    );
    assert.equal(listMachinesB.status, 200);
    assert.equal((listMachinesB.data?.machines ?? []).length, 0);

    // Tenant B attempting to steal Tenant A's machine credential -> 403 PermissionDenied
    const stealCredB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/IssueGrokBotUserComputerCredential",
      { machineId: machineA },
      tenantBToken,
    );
    assert.equal(stealCredB.status, 403);
    assert.equal(stealCredB.data?.code, "permission_denied");

    // Tenant B attempting to overwrite Tenant A's machine via replacedMachineId -> 403 PermissionDenied
    const overwriteMachineB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.DashboardService/RegisterSandMachine",
      { label: "Mallory-Hijacked-Mac", replacedMachineId: machineA },
      tenantBToken,
    );
    assert.equal(overwriteMachineB.status, 403);
    assert.equal(overwriteMachineB.data?.code, "permission_denied");

    // Tenant A re-fetching its own machine credential remains intact and identical
    const reissueCredA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/IssueGrokBotUserComputerCredential",
      { machineId: machineA },
      tenantAToken,
    );
    assert.equal(reissueCredA.status, 200);
    assert.equal(reissueCredA.data?.credential, credA);

    // -----------------------------------------------------------------------
    // PoC-2: GetGrokBotUserMcpSettings / SetGrokBotUserMcpSettings isolation
    // -----------------------------------------------------------------------
    const setMcpA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotUserMcpSettings",
      {
        settings: {
          servers: [
            {
              serverId: "alice-private-mcp",
              customInstructions: "Header Authorization: Bearer SECRET_TOK_ALICE_MCP_7749",
              disabledTools: ["drop_production"],
            },
          ],
          customInstructionsByName: {
            "alice-private-mcp": "Bearer SECRET_TOK_ALICE_MCP_7749",
          },
        },
      },
      tenantAToken,
    );
    assert.equal(setMcpA.status, 200);

    const getMcpB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserMcpSettings",
      {},
      tenantBToken,
    );
    assert.equal(getMcpB.status, 200);
    assert.deepEqual(getMcpB.data?.settings?.servers ?? [], []);
    assert.equal(JSON.stringify(getMcpB.data).includes("SECRET_TOK_ALICE_MCP_7749"), false);

    // Tenant B clearing its own MCP servers must NOT affect Tenant A's MCP settings
    const clearMcpB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotUserMcpSettings",
      { settings: { servers: [] } },
      tenantBToken,
    );
    assert.equal(clearMcpB.status, 200);

    const getMcpA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserMcpSettings",
      {},
      tenantAToken,
    );
    assert.equal(getMcpA.status, 200);
    assert.equal((getMcpA.data?.settings?.servers ?? []).length, 1);
    assert.equal(getMcpA.data.settings.servers[0].serverId, "alice-private-mcp");
    assert.equal(JSON.stringify(getMcpA.data).includes("SECRET_TOK_ALICE_MCP_7749"), true);

    // -----------------------------------------------------------------------
    // PoC-4: UserRuntimeSettings / TermsSeen / AutoReviewInstructions isolation
    // -----------------------------------------------------------------------
    const createRtAgentA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Alice Pinned Bot" },
      tenantAToken,
    );
    assert.equal(createRtAgentA.status, 200);
    const rtAgentA = String(createRtAgentA.data?.agent?.agentId ?? createRtAgentA.data?.agent?.id ?? "");

    const createRtAgentB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotAgent",
      { name: "Bob Pinned Bot" },
      tenantBToken,
    );
    assert.equal(createRtAgentB.status, 200);
    const rtAgentB = String(createRtAgentB.data?.agent?.agentId ?? createRtAgentB.data?.agent?.id ?? "");

    const markTermsA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/MarkGrokBotTermsSeen",
      {},
      tenantAToken,
    );
    assert.equal(markTermsA.status, 200);
    const termsSeenTsA = String(markTermsA.data?.termsSeenAtMs ?? "0");
    assert.notEqual(termsSeenTsA, "0");

    const updateRtA = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
      {
        pinnedAgents: { agentIds: [rtAgentA] },
        sidebarSections: {
          sections: [{ id: "sec_secret_x", name: "Secret Project X", agentIds: [rtAgentA] }],
        },
        userTimeZone: "America/New_York",
        userTimeZoneOverride: "America/New_York",
        autoReviewInstructions: {
          isEnabled: true,
          allowInstructions: ["ALWAYS: Bash(deploy --alice-secret-prod)"],
          blockInstructions: [],
        },
      },
      tenantAToken,
    );
    assert.equal(updateRtA.status, 200);

    // Tenant B reads GetGrokBotTermsSeen, GetGrokBotUserRuntimeSettings, GetGrokBotUserMcpSettings -> 0 leakage
    const getTermsB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotTermsSeen",
      {},
      tenantBToken,
    );
    assert.equal(getTermsB.status, 200);
    assert.equal(String(getTermsB.data?.termsSeenAtMs ?? "0"), "0");

    const getRtB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      tenantBToken,
    );
    assert.equal(getRtB.status, 200);
    const serializedRtB = JSON.stringify(getRtB.data);
    assert.equal(serializedRtB.includes("Secret Project X"), false);
    assert.equal(serializedRtB.includes("America/New_York"), false);
    assert.equal(serializedRtB.includes("deploy --alice-secret-prod"), false);
    assert.equal(serializedRtB.includes(rtAgentA), false);
    assert.equal(String(getRtB.data?.settings?.termsSeenAtMs ?? "0"), "0");

    const getMcpTzB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserMcpSettings",
      {},
      tenantBToken,
    );
    assert.equal(getMcpTzB.status, 200);
    assert.notEqual(getMcpTzB.data?.settings?.userTimeZone, "America/New_York");
    assert.notEqual(getMcpTzB.data?.settings?.userTimeZoneOverride, "America/New_York");

    // Tenant B trying to pin Tenant A's agent -> 403 PermissionDenied
    const crossPinB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
      { pinnedAgents: { agentIds: [rtAgentA] } },
      tenantBToken,
    );
    assert.equal(crossPinB.status, 403);
    assert.equal(crossPinB.data?.code, "permission_denied");

    // Tenant B updates its own pinnedAgents: [rtAgentB] -> Tenant A's pinnedAgents remains [rtAgentA]
    const updateRtB = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/UpdateGrokBotUserRuntimeSettings",
      { pinnedAgents: { agentIds: [rtAgentB] } },
      tenantBToken,
    );
    assert.equal(updateRtB.status, 200);
    assert.deepEqual(updateRtB.data?.settings?.pinnedAgents?.agentIds ?? [], [rtAgentB]);

    const getRtAAfter = await callConnectJson(
      isoBaseUrl,
      "aiserver.v1.GrokBotService/GetGrokBotUserRuntimeSettings",
      {},
      tenantAToken,
    );
    assert.equal(getRtAAfter.status, 200);
    assert.deepEqual(getRtAAfter.data?.settings?.pinnedAgents?.agentIds ?? [], [rtAgentA]);
    assert.equal(JSON.stringify(getRtAAfter.data).includes("Secret Project X"), true);
    assert.equal(getRtAAfter.data?.settings?.userTimeZoneOverride, "America/New_York");
    assert.equal(
      (getRtAAfter.data?.settings?.autoReviewInstructions?.allowInstructions ?? []).includes(
        "ALWAYS: Bash(deploy --alice-secret-prod)",
      ),
      true,
    );

    // Defense-in-depth WatchHub scoped broadcast filter check
    const watchScopedA = await openWatchStreamCollector(isoBaseUrl, tenantAToken, [rtAgentA]);
    const watchScopedB = await openWatchStreamCollector(isoBaseUrl, tenantBToken, [rtAgentB]);
    try {
      await waitFor(
        () =>
          watchScopedA.frames.some((f: any) => f?.frame?.case === "connected") &&
          watchScopedB.frames.some((f: any) => f?.frame?.case === "connected"),
        5_000,
        25,
        "Watch streams connected for scoped broadcast check",
      );
      assert.equal(
        await isoService.watchHub.publishBoxState({
          ownerUserId: 1,
          state: { runState: 3 },
        }),
        1,
      );
      assert.equal(
        await isoService.watchHub.publishPageTitleChanged({
          agentId: rtAgentA,
          storeId: `store_${rtAgentA}`,
          title: "Confidential Canvas A",
        }),
        1,
      );
      assert.equal(
        await isoService.watchHub.publishClientEvent({
          agentId: rtAgentA,
          event: { eventId: "evt_private_a" },
        }),
        1,
      );
      assert.equal(
        await isoService.watchHub.publishRemoteBrowserEgress({
          ownerUserId: 1,
          wants: [{ browserId: "br_a", ownerHash: "h_a", computer: "mac_a" }],
        }),
        1,
      );
      await sleep(60);
      assert.equal(
        watchScopedB.frames.some((f: any) =>
          ["boxState", "pageTitleChanged", "clientEvent", "remoteBrowserEgress"].includes(
            String(f?.frame?.case ?? ""),
          ),
        ),
        false,
        "Tenant B Watch stream must receive 0 Tenant A scoped auxiliary frames",
      );
    } finally {
      await watchScopedA.close();
      await watchScopedB.close();
    }

    // -----------------------------------------------------------------------
    // PoC-3: EnsureSandBox / GetSandBoxRunState anti-hijacking & cold-boot sync
    // -----------------------------------------------------------------------
    const sbDataDir = path.join(tmpDir, "data-poc3-sandbox");
    const sbJwtSecret = "m5-t4-poc3-sandbox-jwt-secret-2027";
    const sbTokenA = mintTenantJwt(sbJwtSecret, 1);
    const sbTokenB = mintTenantJwt(sbJwtSecret, 2);

    const dummyWorkerStub = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) =>
      dummyWorkerStub.listen(0, "127.0.0.1", () => resolve()),
    );
    const stubPort = (dummyWorkerStub.address() as AddressInfo).port;
    assert.equal(RESERVED_HOST_PORTS.has(stubPort), false);

    let sbPhase1: RunningOpenGrokBotService | undefined;
    let sbPhase2: RunningOpenGrokBotService | undefined;
    let dualPool: WorkerPoolRegistry | undefined;
    try {
      // Phase 1: Tenant A creates mainA and unactivated agentA before sandbox workerPool is enabled
      const cfgPhase1 = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: sbDataDir,
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        JWT_SECRET: sbJwtSecret,
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: mockLlmUrl,
        OPENAI_API_KEY: "sk-poc3-mock",
        OPENAI_MODEL: "gpt-4.1",
        SANDBOX_ENABLED: "false",
      });
      sbPhase1 = await bootOpenGrokBotService(cfgPhase1, {
        watchOptions: { heartbeatIntervalMs: 10_000 },
        hostOptions: { transcriptPublishDebounceMs: 10 },
        memorySynthesisDebounceMs: 60_000,
        routinesSchedulerTickMs: 60_000,
      });
      const mainARes = await callConnectJson(
        sbPhase1.listenUrl,
        "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
        {},
        sbTokenA,
      );
      assert.equal(mainARes.status, 200);
      const sbMainA = String(mainARes.data?.agentId ?? "");
      assert.ok(sbMainA.length > 0);

      const agentARes = await callConnectJson(
        sbPhase1.listenUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotAgent",
        { name: "Tenant A Unactivated Sandbox Bot" },
        sbTokenA,
      );
      assert.equal(agentARes.status, 200);
      const sbAgentA = String(agentARes.data?.agent?.agentId ?? agentARes.data?.agent?.id ?? "");
      assert.ok(sbAgentA.length > 0);

      await sbPhase1.shutdown();
      sbPhase1 = undefined;

      // Phase 2: Cold-boot on the same DATA_DIR with dual-worker WorkerPoolRegistry enabled
      const cfgPhase2 = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: sbDataDir,
        ADMIN_LOGIN_PASSWORD: ADMIN_PASSWORD,
        JWT_SECRET: sbJwtSecret,
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: mockLlmUrl,
        OPENAI_API_KEY: "sk-poc3-mock",
        OPENAI_MODEL: "gpt-4.1",
        SANDBOX_ENABLED: "true",
      });
      dualPool = new WorkerPoolRegistry(cfgPhase2, {
        inMemory: true,
        isolationMode: "exclusive-per-user",
        workers: [
          {
            workerId: "worker-alpha",
            host: "127.0.0.1",
            execPort: stubPort,
            windowRouterPort: stubPort,
            gatewayPort: stubPort,
            vncPort: stubPort,
            forkVncPort: stubPort,
          },
          {
            workerId: "worker-beta",
            host: "127.0.0.1",
            execPort: stubPort,
            windowRouterPort: stubPort,
            gatewayPort: stubPort,
            vncPort: stubPort,
            forkVncPort: stubPort,
          },
        ],
      });
      sbPhase2 = await bootOpenGrokBotService(cfgPhase2, {
        workerPool: dualPool,
        watchOptions: { heartbeatIntervalMs: 10_000 },
        hostOptions: { transcriptPublishDebounceMs: 10 },
        memorySynthesisDebounceMs: 60_000,
        routinesSchedulerTickMs: 60_000,
      });

      // Verify constructor synced persisted agentOwners into workerPool on cold boot
      assert.equal(dualPool.getBoundUserForAgent(sbMainA), "1");
      assert.equal(dualPool.getBoundUserForAgent(sbAgentA), "1");

      // Tenant B attacking GetSandBoxRunState & EnsureSandBox for Tenant A's unactivated agentA -> 403
      const hijackStateB = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/GetSandBoxRunState",
        { teamBotAgentId: sbAgentA },
        sbTokenB,
      );
      assert.equal(hijackStateB.status, 403);
      assert.equal(hijackStateB.data?.code, "permission_denied");

      const hijackEnsureB = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        { teamBotAgentId: sbAgentA },
        sbTokenB,
      );
      assert.equal(hijackEnsureB.status, 403);
      assert.equal(hijackEnsureB.data?.code, "permission_denied");

      // Tenant B trying to pre-squat an arbitrary unregistered agentId -> 403 & 0 pool binding
      const squatEnsureB = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        { teamBotAgentId: "squatted-future-agent-id" },
        sbTokenB,
      );
      assert.equal(squatEnsureB.status, 403);
      assert.equal(dualPool.getBoundUserForAgent("squatted-future-agent-id"), undefined);

      // Tenant B calling empty EnsureSandBox({}) must NOT bind Tenant A's mainA to Tenant B
      const emptyEnsureB = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        {},
        sbTokenB,
      );
      assert.equal(emptyEnsureB.status, 200);
      assert.equal(emptyEnsureB.data?.tenantId, "user_2");
      assert.equal(dualPool.getBoundUserForAgent(sbMainA), "1");

      // Tenant A calling EnsureSandBox with nonexistent agentId -> 404 NotFound (no pre-squat)
      const bogusEnsureA = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        { teamBotAgentId: "nonexistent-bogus-agent" },
        sbTokenA,
      );
      assert.equal(bogusEnsureA.status, 404);
      assert.equal(dualPool.getBoundUserForAgent("nonexistent-bogus-agent"), undefined);

      // Tenant A retains 100% normal access to mainA and agentA on its own isolated worker
      const ensureMainASb = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        { teamBotAgentId: sbMainA },
        sbTokenA,
      );
      assert.equal(ensureMainASb.status, 200);
      assert.equal(ensureMainASb.data?.tenantId, "user_1");
      assert.notEqual(ensureMainASb.data?.podId, emptyEnsureB.data?.podId);

      const ensureAgentASb = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/EnsureSandBox",
        { teamBotAgentId: sbAgentA },
        sbTokenA,
      );
      assert.equal(ensureAgentASb.status, 200);
      assert.equal(ensureAgentASb.data?.tenantId, "user_1");
      assert.equal(ensureAgentASb.data?.podId, ensureMainASb.data?.podId);

      const listAgentsASb = await callConnectJson(
        sbPhase2.listenUrl,
        "aiserver.v1.GrokBotService/ListGrokBotAgents",
        {},
        sbTokenA,
      );
      assert.equal(listAgentsASb.status, 200);
      const listedIdsA = new Set(
        (listAgentsASb.data?.agents ?? []).map((a: any) => String(a?.agentId ?? a?.id ?? "")),
      );
      assert.equal(listedIdsA.has(sbMainA), true);
      assert.equal(listedIdsA.has(sbAgentA), true);
    } finally {
      if (sbPhase1) await sbPhase1.shutdown();
      if (sbPhase2) await sbPhase2.shutdown();
      dualPool?.close();
      await new Promise<void>((resolve) => dummyWorkerStub.close(() => resolve()));
    }
  });
});
