#!/usr/bin/env node
/**
 * On-demand live OpenAI-compatible / OpenRouter + unmodified Grok Bot 1.17.0 desktop E2E verifier.
 *
 * Security & Isolation Guarantees:
 * - Never executed automatically by `npm test`; runs ONLY when invoked directly with explicit
 *   `OPENAI_API_KEY`, `OPENAI_BASE_URL`, and `OPENAI_MODEL` environment variables.
 * - Zero hardcoded API keys, tokens, or private credentials; redacts secrets from any error text.
 * - Avoids reserved host ports (1337..1340, 6080..6081, 8443, 18443, 18789) and active displays,
 *   using isolated Xvfb >= :108 (`1440x900x24`, `TMPDIR=/tmp`) and terminating only its own PIDs.
 *
 * Usage:
 *   OPENAI_BASE_URL="https://openrouter.ai/api/v1" \
 *   OPENAI_API_KEY="$LIVE_OPENAI_API_KEY" \
 *   OPENAI_MODEL="openai/gpt-6.2-sol" \
 *   node --experimental-transform-types tools/verify-live-openai-desktop.mjs \
 *     --out artifacts/screenshots/v0.2.0/m2-live-openrouter-grokbot-117.png
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { bootOpenGrokBotService } from "../src/ogbs/index.ts";
import { lookupMessageType } from "../src/ogbs/proto/aiserver-v1-descriptors.ts";
import {
  CONNECT_FLAG_COMPRESSED,
  CONNECT_FLAG_END_STREAM,
  ConnectEnvelopeDecoder,
  gzipDecompressBytes,
} from "../src/ogbs/proto/connect-framing.ts";
import { findFreeDisplay } from "./render-stage-screenshot.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_GROK_BOT_BIN = "/home/box/.openclaw/workspace/grok117-bridge/squashfs-root/grok-bot";
const DEFAULT_OUT_SCREENSHOT = path.join(
  REPO_ROOT,
  "artifacts/screenshots/v0.2.0/m2-live-openrouter-grokbot-117.png",
);
const RESERVED_HOST_PORTS = new Set([1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789]);

const textDecoder = new TextDecoder();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redactSecrets(text, secrets) {
  let out = String(text ?? "");
  for (const s of secrets) {
    if (typeof s === "string" && s.length >= 6) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  return out;
}

async function waitFor(predicate, timeoutMs, intervalMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function killProcessGroupSafe(pid, signal = "SIGKILL") {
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

async function callConnectJson(baseUrl, rpcPath, body, token) {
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
  const data = text ? JSON.parse(text) : {};
  return { status: res.status, data };
}

async function loginModeAPkce(baseUrl, password) {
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
  const tokens = await pollRes.json();
  assert.ok(tokens.accessToken && tokens.accessToken.length > 20);
  return tokens.accessToken;
}

function decodeBase64JsonBody(b64OrText) {
  if (typeof b64OrText !== "string" || b64OrText.length === 0) {
    return {};
  }
  const trimmed = b64OrText.trim();
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  return JSON.parse(Buffer.from(trimmed, "base64").toString("utf8"));
}

async function openWatchTranscriptsStream(baseUrl, token, requestObj) {
  const ReqType = lookupMessageType("aiserver.v1.WatchGrokBotTranscriptsRequest");
  const FrameType = lookupMessageType("aiserver.v1.GrokBotTranscriptWatchFrame");
  const normalizedReq = {
    ...requestObj,
    ...(Array.isArray(requestObj.cursors)
      ? {
          cursors: requestObj.cursors.map((c) => ({
            ...c,
            afterUpdatedSeq:
              typeof c?.afterUpdatedSeq === "bigint" ? c.afterUpdatedSeq : BigInt(c?.afterUpdatedSeq ?? 0),
          })),
        }
      : {}),
  };
  const reqPayload = new ReqType(normalizedReq).toBinary();
  const framedReq = Buffer.alloc(5 + reqPayload.byteLength);
  framedReq.writeUInt8(0x00, 0);
  framedReq.writeUInt32BE(reqPayload.byteLength, 1);
  framedReq.set(reqPayload, 5);

  const ac = new AbortController();
  const res = await fetch(`${baseUrl}/aiserver.v1.GrokBotService/WatchGrokBotTranscripts`, {
    method: "POST",
    headers: {
      "Content-Type": "application/connect+proto",
      "Connect-Protocol-Version": "1",
      Authorization: `Bearer ${token}`,
    },
    body: framedReq,
    signal: ac.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const frames = [];
  const decoder = new ConnectEnvelopeDecoder();
  const reader = res.body.getReader();

  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const envs = decoder.push(value);
        for (const env of envs) {
          if ((env.flags & CONNECT_FLAG_END_STREAM) !== 0) continue;
          const rawBytes =
            (env.flags & CONNECT_FLAG_COMPRESSED) !== 0 ? await gzipDecompressBytes(env.data) : env.data;
          const decoded = FrameType.fromBinary(rawBytes);
          const caseName = String(decoded?.frame?.case ?? "unknown");
          const val = decoded?.frame?.value;
          let entries;
          let deletes;
          if (caseName === "rows" && val) {
            entries = (val.entries ?? []).map((e) => {
              let bodyJson = null;
              if (e.body instanceof Uint8Array && e.body.byteLength > 0) {
                try {
                  bodyJson = JSON.parse(textDecoder.decode(e.body));
                } catch {
                  bodyJson = null;
                }
              }
              return {
                seq: BigInt(e.seq ?? 0),
                updatedSeq: BigInt(e.updatedSeq ?? 0),
                entryId: String(e.entryId ?? ""),
                entryKind: String(e.entryKind ?? ""),
                bodyJson,
              };
            });
            deletes = (val.deletes ?? []).map((d) => ({
              seq: BigInt(d.seq ?? 0),
              updatedSeq: BigInt(d.updatedSeq ?? 0),
              entryId: String(d.entryId ?? ""),
            }));
          }
          frames.push({
            receivedAtMs: Date.now(),
            caseName,
            raw: val,
            ...(entries ? { entries } : {}),
            ...(deletes ? { deletes } : {}),
          });
        }
      }
    } catch {
      // Expected on close
    }
  })();

  await waitFor(
    () =>
      frames.some((f) => f.caseName === "connected") &&
      frames.some((f) => f.caseName === "agentState" && f.raw?.snapshot === true),
    5_000,
    25,
    "WatchGrokBotTranscripts connected + initial snapshot",
  );

  return {
    frames,
    async close() {
      ac.abort();
      try {
        await reader.cancel();
      } catch {}
      await Promise.race([pump, sleep(300)]);
    },
  };
}

export async function runLiveOpenAIDesktopVerification(options = {}) {
  const openaiApiKey = (options.openaiApiKey ?? process.env.OPENAI_API_KEY ?? "").trim();
  const openaiBaseUrl = (options.openaiBaseUrl ?? process.env.OPENAI_BASE_URL ?? "").trim();
  const openaiModel = (options.openaiModel ?? process.env.OPENAI_MODEL ?? "").trim();
  const grokBotBin = (options.grokBotBin ?? process.env.GROK_BOT_BIN ?? DEFAULT_GROK_BOT_BIN).trim();
  const outPath = path.resolve(options.outPath ?? DEFAULT_OUT_SCREENSHOT);
  const verificationTag = options.verificationTag ?? "SOL62-LIVE-742";

  if (!openaiApiKey || !openaiBaseUrl || !openaiModel) {
    throw new Error(
      "Explicit OPENAI_BASE_URL, OPENAI_API_KEY, and OPENAI_MODEL environment variables are required.",
    );
  }
  assert.equal(fs.existsSync(grokBotBin), true, `Expected unmodified Grok Bot 1.17.0 binary at ${grokBotBin}`);

  const adminPassword = `live-verify-${crypto.randomUUID()}`;
  const secretsToRedact = [openaiApiKey, adminPassword];
  const tmpRoot = fs.mkdtempSync("/tmp/ogbs-live-verify-");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  let service;
  let watch;
  let xvfb;
  let grokProc;

  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const cfg = loadOpenGrokBotConfig({
        LISTEN_HOST: "127.0.0.1",
        LISTEN_PORT: "0",
        DATA_DIR: path.join(tmpRoot, `service-data-${attempt}`),
        ADMIN_LOGIN_PASSWORD: adminPassword,
        INFERENCE_PROVIDER: "openai-chat",
        OPENAI_BASE_URL: openaiBaseUrl,
        OPENAI_API_KEY: openaiApiKey,
        OPENAI_MODEL: openaiModel,
      });

      const candidate = await bootOpenGrokBotService(cfg, {
        userComputerHeartbeatMs: 200,
        watchOptions: { heartbeatIntervalMs: 400 },
        hostOptions: { transcriptPublishDebounceMs: 12 },
      });

      const port = Number(new URL(candidate.listenUrl).port);
      if (RESERVED_HOST_PORTS.has(port)) {
        await candidate.shutdown();
        continue;
      }
      service = candidate;
      break;
    }
    assert.ok(service, "Failed to bind unreserved local port for OpenGrokBotService");

    const baseUrl = service.listenUrl;
    const token = await loginModeAPkce(baseUrl, adminPassword);
    secretsToRedact.push(token);

    console.log(
      `[live-verify] Booted OpenGrokBotService at ${baseUrl} -> base_url=${new URL(openaiBaseUrl).origin} model=${openaiModel}`,
    );

    // Seed >= 6 sidebar conversations with pinnedAgents: [] so Grok Bot 1.17.0 renders the full vertical sidebar list
    const ensureMain = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/EnsureGrokBotDefaultMainAgent",
      {},
      token,
    );
    assert.equal(ensureMain.status, 200);

    const companionNames = [
      "M2 Protocol Audit: Watch Stream",
      "M2 Protocol Audit: Crash Heal",
      "M2 Protocol Audit: 3-Tier Rollback",
      "M2 Protocol Audit: Mid-Turn Steer",
      "M2 Protocol Audit: Nonce Ledger",
    ];
    for (const name of companionNames) {
      const res = await callConnectJson(
        baseUrl,
        "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
        { name },
        token,
      );
      assert.equal(res.status, 200);
      await sleep(15);
    }

    await sleep(25);
    const liveAgentTitle = `Live OpenRouter (${openaiModel})`;
    const createLiveRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/CreateGrokBotTemporalAgent",
      { name: liveAgentTitle },
      token,
    );
    assert.equal(createLiveRes.status, 200);
    const liveAgentId = String(createLiveRes.data.agent.agentId || createLiveRes.data.agent.id);

    const setMainRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SetGrokBotMainAgent",
      { agentId: liveAgentId },
      token,
    );
    assert.equal(setMainRes.status, 200);
    assert.deepEqual(setMainRes.data.settings?.pinnedAgents?.agentIds ?? [], []);

    watch = await openWatchTranscriptsStream(baseUrl, token, {
      cursors: [{ agentId: liveAgentId, generation: 0, afterUpdatedSeq: "0" }],
      includeUnlistedAgents: true,
    });

    // Launch unmodified Grok Bot 1.17.0 desktop client on isolated Xvfb >= :108
    const displayNum = findFreeDisplay(108, 189);
    const display = `:${displayNum}`;
    const clientTmp = path.join(tmpRoot, `client-${displayNum}`);
    fs.mkdirSync(clientTmp, { recursive: true });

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
    await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${displayNum}`), 5_000, 60, "Xvfb socket");

    grokProc = spawn(
      grokBotBin,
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
          OPENAI_API_KEY: "",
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

    let winId = "";
    await waitFor(
      () => {
        try {
          const out = execFileSync("/usr/bin/xdotool", ["search", "--onlyvisible", "--name", "."], {
            env: { ...process.env, DISPLAY: display },
            encoding: "utf8",
          }).trim();
          const ids = out.split(/\s+/).filter(Boolean);
          if (ids.length > 0) {
            winId = ids[ids.length - 1];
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

    await sleep(1600);

    const findOpenedLoginUrl = () => {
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
      ]) {
        if (findOpenedLoginUrl() || service.auth.listPendingChallenges().length > 0) break;
        try {
          execFileSync("/usr/bin/xdotool", ["mousemove", String(x), String(y), "click", "1"], {
            env: { ...process.env, DISPLAY: display },
            stdio: "ignore",
          });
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
      () => Boolean(findOpenedLoginUrl()) || service.auth.listPendingChallenges().length > 0,
      12_000,
      120,
      "Grok Bot 1.17.0 /loginDeepControl PKCE trigger",
    );

    const loginUrl = findOpenedLoginUrl();
    if (loginUrl) {
      const getPage = await fetch(loginUrl);
      assert.equal(getPage.status, 200);
      const u = new URL(loginUrl);
      const uuid = u.searchParams.get("uuid");
      const challenge = u.searchParams.get("challenge");
      const approve = await fetch(`${baseUrl}/loginDeepControl`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ uuid, challenge, password: adminPassword, action: "approve" }),
      });
      assert.equal(approve.status, 200);
    } else {
      const pending = service.auth.listPendingChallenges()[0];
      service.auth.approveChallenge(pending.uuid, adminPassword);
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

    await sleep(1800);

    // Ensure main window is focused at 0,0 1440x900 and select top sidebar row 0 (our live agent)
    try {
      const out = execFileSync("/usr/bin/xdotool", ["search", "--onlyvisible", "--name", "."], {
        env: { ...process.env, DISPLAY: display },
        encoding: "utf8",
      }).trim();
      const ids = out.split(/\s+/).filter(Boolean);
      const mainWin = ids[ids.length - 1];
      if (mainWin) {
        execFileSync(
          "/usr/bin/xdotool",
          ["windowmove", mainWin, "0", "0", "windowsize", mainWin, "1440", "900", "windowfocus", mainWin],
          { env: { ...process.env, DISPLAY: display }, stdio: "ignore" },
        );
      }
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
    } catch {}

    await sleep(600);

    const awaitTurnSettledOrFail = async (nonce, label, timeoutMs = 30_000) => {
      const startMs = Date.now();
      await waitFor(
        () => {
          const failureFrame = watch.frames.find(
            (f) => f.caseName === "turnFailed" && f.raw?.agentId === liveAgentId,
          );
          if (failureFrame) {
            throw new Error(
              `${label} emitted turnFailed: ${redactSecrets(failureFrame.raw?.summary ?? "unknown", secretsToRedact)}`,
            );
          }
          return watch.frames.some(
            (f) =>
              f.caseName === "agentState" &&
              !f.raw?.snapshot &&
              (f.raw?.live ?? []).some(
                (ls) =>
                  ls.agentId === liveAgentId &&
                  ls.isRunning === false &&
                  ls.lastTurnSettlement?.clientNonce === nonce,
              ),
          );
        },
        timeoutMs,
        80,
        label,
      );
      return Date.now() - startMs;
    };

    // Round 1: Live online OpenRouter inference + SendToUser tool streaming with verification tag
    const nonce1 = `live_r1_${crypto.randomUUID().slice(0, 8)}`;
    const prompt1 = `Hello! Please introduce yourself in one concise sentence and end your reply with the exact verification tag [${verificationTag}].`;
    console.log(`[live-verify] Sending Round 1 prompt to ${openaiModel}...`);
    const send1 = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: liveAgentId,
        messageId: nonce1,
        text: prompt1,
      },
      token,
    );
    assert.equal(send1.status, 200);
    const turn1LatencyMs = await awaitTurnSettledOrFail(nonce1, "Round 1 live OpenRouter turn settlement");
    console.log(`[live-verify] Round 1 settled in ${turn1LatencyMs}ms`);

    // Round 2: Follow-up verifying multi-turn PromptMessage[] + role="tool" history replay
    const nonce2 = `live_r2_${crypto.randomUUID().slice(0, 8)}`;
    const prompt2 =
      "Multi-turn memory check: repeat the exact bracketed verification tag from your Round 1 reply and confirm in one short sentence that our two-turn live session is active.";
    console.log(`[live-verify] Sending Round 2 follow-up prompt to ${openaiModel}...`);
    const send2 = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/SendGrokBotUserMessage",
      {
        agentId: liveAgentId,
        messageId: nonce2,
        text: prompt2,
      },
      token,
    );
    assert.equal(send2.status, 200);
    const turn2LatencyMs = await awaitTurnSettledOrFail(nonce2, "Round 2 live OpenRouter turn settlement");
    console.log(`[live-verify] Round 2 settled in ${turn2LatencyMs}ms`);

    // Audit authoritative ServerTranscriptLedgerDb entries via ListGrokBotTranscriptEntries
    const listRes = await callConnectJson(
      baseUrl,
      "aiserver.v1.GrokBotService/ListGrokBotTranscriptEntries",
      { agentId: liveAgentId, limit: 50 },
      token,
    );
    assert.equal(listRes.status, 200);
    const chronologicalBodies = [...(listRes.data.entries ?? [])]
      .reverse()
      .map((e) => decodeBase64JsonBody(e.body));

    const serializedLedger = JSON.stringify(chronologicalBodies);
    assert.equal(
      serializedLedger.includes('"NONE"'),
      false,
      "Memory extraction 'NONE' must never leak into transcript ledger",
    );
    assert.equal(
      chronologicalBodies.some((b) => b.kind === "message" && b.role === "assistant"),
      false,
      "Private plain assistant text must never leak as visible message bubbles",
    );

    const sendBubbles = chronologicalBodies.filter((b) => b.kind === "send-message");
    assert.ok(
      sendBubbles.length >= 2,
      `Expected >= 2 durable send-message replies across 2 live turns, got ${sendBubbles.length}`,
    );

    const reply1Text = String(sendBubbles[0]?.message?.content ?? "");
    const reply2Text = String(sendBubbles[sendBubbles.length - 1]?.message?.content ?? "");
    assert.ok(
      reply1Text.includes(verificationTag),
      `Round 1 reply must include verification tag ${verificationTag}, got: ${redactSecrets(reply1Text, secretsToRedact)}`,
    );
    assert.ok(
      reply2Text.includes(verificationTag),
      `Round 2 reply must recall verification tag ${verificationTag} from multi-turn context, got: ${redactSecrets(reply2Text, secretsToRedact)}`,
    );

    const streamingDeltaCount = watch.frames
      .filter((f) => f.caseName === "rows" && f.raw?.agentId === liveAgentId)
      .flatMap((f) => f.entries ?? [])
      .filter((e) => e.entryKind === "send-message" && e.bodyJson?.streaming === true).length;

    console.log(`[live-verify] Live WatchGrokBotTranscripts streaming=true frames observed: ${streamingDeltaCount}`);
    console.log(`[live-verify] Round 1 Reply: ${redactSecrets(reply1Text, secretsToRedact)}`);
    console.log(`[live-verify] Round 2 Reply: ${redactSecrets(reply2Text, secretsToRedact)}`);

    // Re-click sidebar row 0 (top most-recent conversation) & allow React render settle before x11grab
    try {
      execFileSync("/usr/bin/xdotool", ["mousemove", "110", "90", "click", "1"], {
        env: { ...process.env, DISPLAY: display },
        stdio: "ignore",
      });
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
        outPath,
      ],
      { stdio: "inherit" },
    );

    assert.equal(fs.existsSync(outPath), true, `Expected live screenshot at ${outPath}`);
    const stat = fs.statSync(outPath);
    assert.ok(stat.size > 40 * 1024, `Expected real Grok Bot 1.17.0 UI screenshot > 40KB, got ${stat.size} bytes`);

    const server5xx = service.httpServer
      .getRecordedRequests()
      .slice(recordedOffset)
      .filter((r) => r.statusCode >= 500);
    assert.deepEqual(server5xx, [], `Unexpected 5xx RPCs during live desktop run: ${JSON.stringify(server5xx)}`);

    console.log(`[live-verify] Captured real Grok Bot 1.17.0 screenshot (${stat.size} bytes) -> ${outPath}`);
    return {
      model: openaiModel,
      outPath,
      screenshotBytes: stat.size,
      turn1LatencyMs,
      turn2LatencyMs,
      streamingDeltaCount,
      entryCount: chronologicalBodies.length,
      reply1Text: redactSecrets(reply1Text, secretsToRedact),
      reply2Text: redactSecrets(reply2Text, secretsToRedact),
    };
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.stack ?? err.message : String(err), secretsToRedact);
    throw new Error(safeMsg);
  } finally {
    if (watch) {
      await watch.close().catch(() => {});
    }
    killProcessGroupSafe(grokProc?.pid, "SIGKILL");
    if (xvfb?.pid) {
      try {
        process.kill(xvfb.pid, "SIGTERM");
      } catch {}
    }
    if (service) {
      await service.shutdown().catch(() => {});
    }
    await sleep(250);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx !== -1 && args[outIdx + 1] ? args[outIdx + 1] : DEFAULT_OUT_SCREENSHOT;

  if (!process.env.OPENAI_API_KEY || !process.env.OPENAI_BASE_URL || !process.env.OPENAI_MODEL) {
    console.error(
      "Usage: OPENAI_BASE_URL=<url> OPENAI_API_KEY=<key> OPENAI_MODEL=<model> node --experimental-transform-types tools/verify-live-openai-desktop.mjs [--out <png>]",
    );
    process.exit(1);
  }

  await runLiveOpenAIDesktopVerification({ outPath });
}
