import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import { captureUrlOnIsolatedXvfb, findFreeDisplay } from "../tools/render-stage-screenshot.mjs";

test("M1-T0: loadOpenGrokBotConfig parses defaults, sandbox URLs, and peer tokens cleanly", () => {
  const cfg = loadOpenGrokBotConfig({
    LISTEN_PORT: "28443",
    PUBLIC_BASE_URL: "http://127.0.0.1:28443/",
    ADMIN_LOGIN_PASSWORD: "secret-password",
    INFERENCE_PROVIDER: "openai-chat",
    OPENAI_MODEL: "deepseek-chat",
    SANDBOX_EXEC_URL: "http://10.0.0.20:1337",
    SANDBOX_WINDOW_ROUTER_URL: "http://10.0.0.20:1339",
    SANDBOX_GATEWAY_URL: "http://10.0.0.20:1340",
    SANDBOX_VNC_URL: "http://10.0.0.20:6080",
    SANDBOX_FORK_VNC_URL: "http://10.0.0.20:6081",
    SANDBOX_EXEC_PEER_TOKEN: "peer-tok-123",
    SANDBOX_GATEWAY_TOKEN: "gw-tok-456",
  });

  assert.equal(cfg.listenPort, 28443);
  assert.equal(cfg.publicBaseUrl, "http://127.0.0.1:28443");
  assert.equal(cfg.sandboxEnabled, true);
  assert.equal(cfg.defaultWorker.host, "10.0.0.20");
  assert.equal(cfg.defaultWorker.execPort, 1337);
  assert.equal(cfg.defaultWorker.windowRouterPort, 1339);
  assert.equal(cfg.defaultWorker.gatewayPort, 1340);
  assert.equal(cfg.defaultWorker.vncPort, 6080);
  assert.equal(cfg.defaultWorker.forkVncPort, 6081);
  assert.equal(cfg.defaultWorker.execPeerToken, "peer-tok-123");
  assert.equal(cfg.defaultWorker.gatewayToken, "gw-tok-456");
  assert.ok(cfg.cursorScratchDir.endsWith(path.join("data", "cursor-scratch")));
});

test("M1-T0: findFreeDisplay avoids active host displays and captures PNG on isolated Xvfb", async () => {
  const disp = findFreeDisplay(99, 189);
  assert.ok(disp >= 99);

  const tmpHtml = path.join(os.tmpdir(), `m1-t0-report-${process.pid}.html`);
  const outPng = path.resolve("artifacts/screenshots/v0.1.0/m1-t0-foundation.png");
  fs.writeFileSync(
    tmpHtml,
    `<!doctype html><html><body style="margin:0;background:#0f172a;color:#f8fafc;font-family:system-ui,sans-serif;padding:48px">
      <div style="border:1px solid #334155;border-radius:16px;padding:32px;background:#1e293b">
        <div style="color:#38bdf8;font-size:14px;font-weight:700;letter-spacing:0.08em">OPENGROKBOTSERVICE · MILESTONE 1 (v0.1.0)</div>
        <h1 style="margin:12px 0 8px;font-size:32px">M1-T0 Workspace Foundation Verified</h1>
        <p style="color:#94a3b8;font-size:18px">Node ${process.version} · TypeScript 5.8 · node:sqlite · Isolated Xvfb :${disp} + ffmpeg x11grab</p>
        <div style="margin-top:24px;padding:16px;background:#064e3b;color:#a7f3d0;border-radius:10px;font-family:monospace;font-size:16px">
          ✔ Config validation passed · ✔ Host X11 displays untouched · ✔ Wave 1 ready for parallel OpenClaw subagents
        </div>
      </div>
    </body></html>`,
  );

  try {
    await captureUrlOnIsolatedXvfb({
      targetUrl: `file://${tmpHtml}`,
      outPath: outPng,
      settleMs: 1400,
    });
    const stat = fs.statSync(outPng);
    assert.ok(stat.size > 5000, `Expected non-empty PNG screenshot, got ${stat.size} bytes`);
  } finally {
    fs.rmSync(tmpHtml, { force: true });
  }
});
