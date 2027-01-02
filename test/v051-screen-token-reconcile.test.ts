import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  EXEC_PEER_TOKEN_HEADER,
  SAND_BOX_DISPLAY_HEADER,
  SAND_BOX_WINDOW_OWNER_HEADER,
  SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH,
  createDetachedSandContext,
  createOpenForeverBoxService,
  createSandBoxNoMonitorAvailableError,
} from "../src/ogbs/box/remote-worker-sand-box.ts";
import { WorkerPoolRegistry, normalizeWorkerEndpoint } from "../src/ogbs/box/worker-pool-registry.ts";
import { loadOpenGrokBotConfig } from "../src/ogbs/config.ts";
import type * as PortedCoreNamespace from "../src/ported/e4c9fc7-core.cjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const localRequire = createRequire(pathToFileURL(path.join(REPO_ROOT, "package.json")).href);
const portedCore = localRequire(
  path.join(REPO_ROOT, "src/ported/e4c9fc7-core.cjs"),
) as typeof PortedCoreNamespace;

const SANDBOX_DOCKER_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";

const FORBIDDEN_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
  21337, 21338, 21339, 21340, 26080, 26081,
]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 35_000,
  intervalMs = 150,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function allocateHighLoopbackPorts(count: number): Promise<number[]> {
  const chosen: number[] = [];
  const used = new Set<number>(FORBIDDEN_HOST_PORTS);
  const startOffset = crypto.randomInt(0, 3000);

  for (let i = 0; i < 6500 && chosen.length < count; i++) {
    const candidate = 31000 + ((startOffset + i) % 6500);
    if (used.has(candidate)) {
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
      used.add(candidate);
      chosen.push(candidate);
    }
  }

  if (chosen.length < count) {
    throw new Error(`Failed to allocate ${count} free high loopback ports`);
  }
  return chosen;
}

function isValidPngOrWebpBytes(raw: Uint8Array | string | null | undefined): boolean {
  if (!raw) {
    return false;
  }
  const b =
    typeof raw === "string"
      ? Buffer.from(raw.replace(/^data:image\/[A-Za-z0-9.+-]+;base64,/i, ""), "base64")
      : Buffer.from(raw);
  if (b.byteLength < 64) {
    return false;
  }
  const isPng = b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const isWebp =
    b.subarray(0, 4).equals(Buffer.from("RIFF", "ascii")) &&
    b.subarray(8, 12).equals(Buffer.from("WEBP", "ascii"));
  const isJpeg = b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  return isPng || isWebp || isJpeg;
}

async function execShellOnAccessor(
  ctx: PortedCoreNamespace.SandContext,
  rawAccessor: unknown,
  command: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const accessor = rawAccessor as PortedCoreNamespace.ExecutorResourceAccessor;
  const shell = accessor.get(portedCore.shellExecutorResource);
  const res = await shell.execute(ctx, {
    command,
    workingDirectory: "/workspace",
    toolCallId: `v051-f3-shell-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    timeout: 25_000,
    skipApproval: true,
    parsingResult: {
      parsingFailed: false,
      executableCommands: [{ name: "bash", args: [], fullText: command }],
      hasRedirects: false,
      hasCommandSubstitution: false,
    },
  });
  assert.equal(
    res?.result?.case,
    "success",
    `Expected shell execution success for "${command}", got: ${String(res?.result?.case)}`,
  );
  return {
    exitCode: Number(res.result.value.exitCode ?? -1),
    stdout: String(res.result.value.stdout ?? ""),
    stderr: String(res.result.value.stderr ?? ""),
  };
}

describe("V051-F3: Sandbox Screen Owner Token Reconciliation, Control-Plane Restart Self-Healing & Per-cursorDataDir Seat Persistence", () => {
  const RUN_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const CONTAINER_NAME = `ogbs-v051-f3-e2e-${RUN_ID}`;
  const WORKER_ID = "worker-v051-f3";
  const EXEC_TOKEN = "local";
  const EXEC_PEER_TOKEN = `peer_v051_f3_${crypto.randomBytes(12).toString("hex")}`;
  const GATEWAY_TOKEN = `gw_v051_f3_${crypto.randomBytes(16).toString("hex")}`;

  let tmpRoot = "";
  let p1337 = 0;
  let p1339 = 0;
  let p1340 = 0;
  let p6080 = 0;
  let p6081 = 0;
  let containerStarted = false;
  let hostGlobalAssignmentsBefore: Buffer | null = null;
  const hostGlobalAssignmentsPath = path.join(os.homedir(), ".sand-window-assignments.json");

  const removeTestContainerSafe = (): void => {
    try {
      execFileSync("docker", ["rm", "-f", CONTAINER_NAME], { stdio: "ignore" });
    } catch {}
  };

  const dockerExec = (script: string): string => {
    return execFileSync("docker", ["exec", CONTAINER_NAME, "bash", "-lc", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  };

  const buildWorkerEndpoint = () =>
    normalizeWorkerEndpoint({
      workerId: WORKER_ID,
      host: "127.0.0.1",
      execPort: p1337,
      windowRouterPort: p1339,
      gatewayPort: p1340,
      vncPort: p6080,
      forkVncPort: p6081,
      execToken: EXEC_TOKEN,
      execPeerToken: EXEC_PEER_TOKEN,
      gatewayToken: GATEWAY_TOKEN,
    });

  before(async () => {
    hostGlobalAssignmentsBefore = fs.existsSync(hostGlobalAssignmentsPath)
      ? fs.readFileSync(hostGlobalAssignmentsPath)
      : null;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ogbs-v051-f3-"));
    const ports = await allocateHighLoopbackPorts(5);
    [p1337, p1339, p1340, p6080, p6081] = ports as [number, number, number, number, number];
    for (const p of ports) {
      assert.equal(FORBIDDEN_HOST_PORTS.has(p), false, `Port ${p} must not touch reserved ports`);
    }

    process.once("exit", removeTestContainerSafe);
    execFileSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        CONTAINER_NAME,
        "--shm-size=2g",
        "-p",
        `127.0.0.1:${p1337}:1337`,
        "-p",
        `127.0.0.1:${p1339}:1339`,
        "-e",
        "SAND_BOX_AUTO_UPDATE=0",
        "-e",
        `SAND_GATEWAY_TOKEN=${GATEWAY_TOKEN}`,
        "-e",
        `SAND_EXEC_PEER_TOKEN=${EXEC_PEER_TOKEN}`,
        "-e",
        `EXEC_DAEMON_AUTH_TOKEN=${EXEC_TOKEN}`,
        "-e",
        "SAND_GATEWAY_BIND_HOST=0.0.0.0",
        "-e",
        "SAND_HOST_PORT=1340",
        "-e",
        "SAND_BOX_SCRIPT_SYNC_DISABLED=1",
        "-e",
        "SAND_ISOLATED_DEPLOYMENT=1",
        "-e",
        "SAND_USER_NON_ROOT=1",
        "-e",
        "SAND_SUPERVISOR_ENABLED=1",
        "-e",
        "GROK_BOT_INPLACE_UPDATES=0",
        "-e",
        "SAND_HOST_BUNDLE_S3_BASE_URL=http://127.0.0.254:9",
        "-e",
        "SAND_EGRESS_TUNNEL_ENABLED=0",
        "-e",
        "SAND_DISABLE_TELEMETRY=1",
        SANDBOX_DOCKER_IMAGE,
      ],
      { stdio: "pipe" },
    );
    containerStarted = true;

    await waitFor(
      async () => {
        try {
          const pingInit = {
            method: "POST",
            headers: {
              Authorization: `Bearer ${EXEC_TOKEN}`,
              [EXEC_PEER_TOKEN_HEADER]: EXEC_PEER_TOKEN,
              "Content-Type": "application/proto",
              "Connect-Protocol-Version": "1",
            },
            body: new Uint8Array(0),
          };
          const [ping1337, ping1339] = await Promise.all([
            fetch(`http://127.0.0.1:${p1337}/agent.v1.ControlService/Ping`, pingInit),
            fetch(`http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`, pingInit),
          ]);
          return ping1337.status === 200 && ping1339.status === 200;
        } catch {
          return false;
        }
      },
      40_000,
      250,
      `real sand-box container (${CONTAINER_NAME}) :1337/:1339 readiness`,
    );

    // Start lightweight local HTTP doc server inside container for offline Playwright Browser checks
    dockerExec(
      [
        "set -e",
        "mkdir -p /tmp/v051-f3-web",
        "cat <<'EOF' > /tmp/v051-f3-web/index.html\n<!doctype html><html><head><meta charset=\"utf-8\"><title>v051-f3-screen-ready</title></head><body><h1>V051-F3 Screen Reconcile OK</h1></body></html>\nEOF",
        "chown -R box:box /tmp/v051-f3-web",
        "su - box -c 'nohup python3 -m http.server 19180 --bind 127.0.0.1 --directory /tmp/v051-f3-web >/tmp/v051-f3-web.log 2>&1 </dev/null &'",
        "for i in $(seq 1 30); do curl -fsS http://127.0.0.1:19180/ >/dev/null 2>&1 && break; sleep 0.1; done",
      ].join("\n"),
    );
  });

  after(() => {
    if (containerStarted) {
      removeTestContainerSafe();
    }
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. Self-heals external overwrites of container /tmp/sand-window-tokens.d/2 and /home/box/.sand-window-assignments.json across Agent A & Agent B with zero SandBoxNoMonitorAvailableError", async (t) => {
    const caseDir = path.join(tmpRoot, "case1");
    const cursorDataDir = path.join(caseDir, "cursor-data");
    fs.mkdirSync(cursorDataDir, { recursive: true });

    const cfg = loadOpenGrokBotConfig({
      DATA_DIR: path.join(caseDir, "ogbs-data"),
      JWT_SECRET: `jwt-case1-${RUN_ID}`,
    });
    const pool = new WorkerPoolRegistry(cfg, {
      workers: [buildWorkerEndpoint()],
      defaultAgentUserId: 1,
    });
    const foreverBox = createOpenForeverBoxService(pool, {
      cursorDataDir,
      fallbackUserId: 1,
    });
    t.after(async () => {
      await foreverBox.dispose();
      pool.close();
    });

    const ctx = createDetachedSandContext("v051-f3-case1");
    const nativeNoMonitorSample = await createSandBoxNoMonitorAvailableError();

    // 1a. Agent A initially claims display `:2` and executes real X11 + Shell + Playwright operations
    const statusA1 = await foreverBox.ensure("agent-a");
    assert.equal(statusA1.state, "running");
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-a"), 2);

    const connA1 = await foreverBox.box.ensureReady(ctx, "agent-a");
    const accessorA1 = connA1.remoteAccessor as PortedCoreNamespace.ExecutorResourceAccessor;
    assert.notEqual(
      (accessorA1.get(portedCore.computerUseExecutorResource) as any)?.constructor,
      nativeNoMonitorSample.constructor,
    );

    const shellA1 = await execShellOnAccessor(
      ctx,
      connA1.remoteAccessor,
      [
        'set -e',
        'test "$DISPLAY" = ":2"',
        'curl -fsS http://127.0.0.1:9224/json/version >/dev/null',
        'curl -fsS -X PUT "http://127.0.0.1:9224/json/new?http://127.0.0.1:19180/?agent=a&step=1" >/dev/null',
        'for i in $(seq 1 30); do curl -fsS http://127.0.0.1:9224/json/list | grep -q "v051-f3-screen-ready" && break; sleep 0.1; done',
        'printf "%s|" "$DISPLAY"',
        'curl -fsS http://127.0.0.1:9224/json/list | grep -o "v051-f3-screen-ready" | head -n 1',
      ].join("; "),
    );
    assert.equal(shellA1.exitCode, 0);
    assert.equal(shellA1.stdout.trim(), ":2|v051-f3-screen-ready");

    const mcpHostA = (await foreverBox.box.agentMcpHost(ctx, "agent-a")) as {
      loadMcpServers: (loadCtx: PortedCoreNamespace.SandContext, configJson: string) => Promise<unknown>;
    };
    assert.ok(mcpHostA && typeof mcpHostA.loadMcpServers === "function");
    await mcpHostA.loadMcpServers(
      ctx,
      JSON.stringify({
        mcpServers: {
          "playwright-win-2": {
            type: "stdio",
            command: "/usr/local/bin/playwright-mcp",
            args: ["--cdp-endpoint", "http://127.0.0.1:9224", "--codegen", "none"],
          },
        },
      }),
    );

    const shotA1 = await foreverBox.captureScreenshot("agent-a");
    assert.equal(isValidPngOrWebpBytes(shotA1), true, "Initial Agent A X11 screenshot must succeed");

    const remoteBox = foreverBox.routingSandBox.remoteBoxForAgent("agent-a");
    const initialTokenA = remoteBox.getCachedForkWindowOwnerToken(2);
    assert.ok(initialTokenA && initialTokenA.length > 0);

    // Verify Host-A isolated persistence file exists under `cursorDataDir` and NEVER touches Host-A `~/.sand-window-assignments.json`
    const expectedLocalSeatFile = path.join(cursorDataDir, `window-assignments-${WORKER_ID}.json`);
    assert.equal(remoteBox.getLocalSeatAssignmentsPath(), expectedLocalSeatFile);
    assert.equal(fs.existsSync(expectedLocalSeatFile), true);
    const persistedSeatJson1 = JSON.parse(fs.readFileSync(expectedLocalSeatFile, "utf8")) as {
      assignments: Record<string, number>;
      tokens: Record<string, string>;
    };
    assert.equal(persistedSeatJson1.assignments["agent-a"], 2);
    assert.equal(persistedSeatJson1.tokens["agent-a"], initialTokenA);

    const initialXvfb2Pid = dockerExec("tr -dc '0-9' </tmp/.X2-lock").trim();
    assert.match(initialXvfb2Pid, /^\d+$/);

    // 1b. Simulate external overwrite of BOTH `/tmp/sand-window-tokens.d/2` AND `/home/box/.sand-window-assignments.json` inside container
    const externalToken1 = "ext-overwritten-token-conflict-01";
    dockerExec(
      [
        "set -e",
        `printf '%s' '${externalToken1}' > /tmp/sand-window-tokens.d/2`,
        `printf '%s' '{"assignments":{"external-viewer":2},"tokens":{"external-viewer":"${externalToken1}"}}' > ${SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH}`,
      ].join("\n"),
    );

    // Confirm `:1339` genuinely rejects the stale `initialTokenA` with HTTP 403 `owner-token mismatch` right now
    const rawMismatchProbe = await fetch(
      `http://127.0.0.1:${p1339}/agent.v1.ControlService/Ping`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${EXEC_TOKEN}`,
          [EXEC_PEER_TOKEN_HEADER]: EXEC_PEER_TOKEN,
          [SAND_BOX_DISPLAY_HEADER]: "2",
          [SAND_BOX_WINDOW_OWNER_HEADER]: initialTokenA,
          "Content-Type": "application/proto",
        },
        body: new Uint8Array(0),
      },
    );
    assert.equal(rawMismatchProbe.status, 403);
    assert.match(await rawMismatchProbe.text(), /owner-token mismatch/);

    // 1c. Mid-flight self-heal: already-obtained `connA1.remoteAccessor` & `mcpHostA` AND
    //     fresh `foreverBox.ensure` / `captureScreenshot` for Agent A & Agent B must 100% self-heal!
    const shellA2AfterTamper = await execShellOnAccessor(
      ctx,
      connA1.remoteAccessor,
      [
        'set -e',
        'curl -fsS -X PUT "http://127.0.0.1:9224/json/new?http://127.0.0.1:19180/?agent=a&step=2-after-overwrite" >/dev/null',
        'printf "%s" "$DISPLAY"',
      ].join("; "),
    );
    assert.equal(shellA2AfterTamper.exitCode, 0);
    assert.equal(shellA2AfterTamper.stdout.trim(), ":2");

    // Overwrite a second time (both `:2` and pre-seeding `:3`!) right before `mcpHostA.loadMcpServers`,
    // `foreverBox.ensure("agent-a")`, and `foreverBox.ensure("agent-b")`!
    const externalToken2 = "ext-overwritten-token-conflict-02";
    dockerExec(
      [
        "set -e",
        "mkdir -p /tmp/sand-window-tokens.d",
        `printf '%s' '${externalToken2}' > /tmp/sand-window-tokens.d/2`,
        `printf '%s' 'ext-preseeded-token-3' > /tmp/sand-window-tokens.d/3`,
        `printf '%s' '{"assignments":{"external-viewer-2":2,"external-viewer-3":3},"tokens":{"external-viewer-2":"${externalToken2}","external-viewer-3":"ext-preseeded-token-3"}}' > ${SHARED_DESKTOP_ASSIGNMENTS_BOX_PATH}`,
      ].join("\n"),
    );

    await mcpHostA.loadMcpServers(
      ctx,
      JSON.stringify({
        mcpServers: {
          "playwright-win-2": {
            type: "stdio",
            command: "/usr/local/bin/playwright-mcp",
            args: ["--cdp-endpoint", "http://127.0.0.1:9224", "--codegen", "none"],
          },
        },
      }),
    );

    // Overwrite a third time right before `foreverBox.ensure("agent-a")` to directly exercise `ensureWindow` reconciliation
    dockerExec(`printf '%s' 'ext-overwritten-token-conflict-03' > /tmp/sand-window-tokens.d/2`);

    const statusA2 = await foreverBox.ensure("agent-a");
    assert.equal(statusA2.state, "running");
    const shotA2 = await foreverBox.captureScreenshot("agent-a");
    assert.equal(
      isValidPngOrWebpBytes(shotA2),
      true,
      "Agent A must self-heal and capture X11 screenshot on :2 without SandBoxNoMonitorAvailableError",
    );

    // Xvfb `:2` process must not have been needlessly killed during token reconciliation
    const postHealXvfb2Pid = dockerExec("tr -dc '0-9' </tmp/.X2-lock").trim();
    assert.equal(postHealXvfb2Pid, initialXvfb2Pid, "Healthy Xvfb :2 should be adopted in-place");

    // Agent B now requests a screen alongside Agent A -> gets `:3` (even though `/tmp/sand-window-tokens.d/3`
    // and `/home/box/.sand-window-assignments.json` were externally pre-seeded!) and executes X11 + Chromium CDP cleanly
    const statusB = await foreverBox.ensure("agent-b");
    assert.equal(statusB.state, "running");
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-b"), 3);

    const connB = await foreverBox.box.ensureReady(ctx, "agent-b");
    const shellB = await execShellOnAccessor(
      ctx,
      connB.remoteAccessor,
      [
        'set -e',
        'test "$DISPLAY" = ":3"',
        'curl -fsS -X PUT "http://127.0.0.1:9225/json/new?http://127.0.0.1:19180/?agent=b" >/dev/null',
        'for i in $(seq 1 30); do curl -fsS http://127.0.0.1:9225/json/list | grep -q "v051-f3-screen-ready" && break; sleep 0.1; done',
        'printf "%s|" "$DISPLAY"',
        'curl -fsS http://127.0.0.1:9225/json/list | grep -o "v051-f3-screen-ready" | head -n 1',
      ].join("; "),
    );
    assert.equal(shellB.exitCode, 0);
    assert.equal(shellB.stdout.trim(), ":3|v051-f3-screen-ready");

    const shotB = await foreverBox.captureScreenshot("agent-b");
    assert.equal(
      isValidPngOrWebpBytes(shotB),
      true,
      "Agent B must allocate :3 and capture X11 screenshot cleanly",
    );

    // Cleanly release Agent A & B before Case 2 so Case 2 starts from clean displays (also verifies releaseAgent after external tampering!)
    await foreverBox.releaseAgent("agent-a");
    await foreverBox.releaseAgent("agent-b");
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-a"), undefined);
    assert.equal(foreverBox.routingSandBox.getAgentWindowIndex("agent-b"), undefined);
  });

  it("2. Reconciles live screens when OpenGrokBotService / RoutingWorkerSandBox restarts without restarting sand-worker container (both same cursorDataDir AND brand-new empty cursorDataDir)", async () => {
    const case2Root = path.join(tmpRoot, "case2");
    const sharedCursorDataDir = path.join(case2Root, "cursor-data-persisted");
    const emptyCursorDataDir = path.join(case2Root, "cursor-data-brand-new-empty");
    fs.mkdirSync(sharedCursorDataDir, { recursive: true });
    fs.mkdirSync(emptyCursorDataDir, { recursive: true });

    const ctx = createDetachedSandContext("v051-f3-case2");
    const runtimeMarkerPath = "/tmp/sand-window-2/ogbs-v051-f3-instance1.marker";
    const runtimeMarkerValue = `marker-inst1-${RUN_ID}`;

    // =========================================================================
    // Phase 1: Control-Plane Instance 1 allocates `:2` (Agent A) & `:3` (Agent B)
    //          and leaves a live runtime marker inside `:2`.
    // =========================================================================
    let instance1Xvfb2Pid = "";
    let instance1TokenA = "";
    let instance1TokenB = "";
    {
      const cfg1 = loadOpenGrokBotConfig({
        DATA_DIR: path.join(case2Root, "ogbs-data-1"),
        JWT_SECRET: `jwt-case2-inst1-${RUN_ID}`,
      });
      const pool1 = new WorkerPoolRegistry(cfg1, {
        workers: [buildWorkerEndpoint()],
        defaultAgentUserId: 1,
      });
      const fb1 = createOpenForeverBoxService(pool1, {
        cursorDataDir: sharedCursorDataDir,
        fallbackUserId: 1,
        remoteBoxOptions: { maxWindows: 4 }, // Only `:2`, `:3`, `:4` exist!
      });

      try {
        await fb1.ensure("agent-a");
        await fb1.ensure("agent-b");
        assert.equal(fb1.routingSandBox.getAgentWindowIndex("agent-a"), 2);
        assert.equal(fb1.routingSandBox.getAgentWindowIndex("agent-b"), 3);

        const connA = await fb1.box.ensureReady(ctx, "agent-a");
        const connB = await fb1.box.ensureReady(ctx, "agent-b");

        // Leave live runtime marker inside `/tmp/sand-window-2` (wiped if `stop-window 2` runs)
        const markerWrite = await execShellOnAccessor(
          ctx,
          connA.remoteAccessor,
          `printf '%s|%s' "$DISPLAY" '${runtimeMarkerValue}' > '${runtimeMarkerPath}' && cat '${runtimeMarkerPath}'`,
        );
        assert.equal(markerWrite.exitCode, 0);
        assert.equal(markerWrite.stdout.trim(), `:2|${runtimeMarkerValue}`);

        const checkB = await execShellOnAccessor(
          ctx,
          connB.remoteAccessor,
          'printf "%s" "$DISPLAY"',
        );
        assert.equal(checkB.stdout.trim(), ":3");

        assert.equal(isValidPngOrWebpBytes(await fb1.captureScreenshot("agent-a")), true);
        assert.equal(isValidPngOrWebpBytes(await fb1.captureScreenshot("agent-b")), true);

        const rbox1 = fb1.routingSandBox.remoteBoxForAgent("agent-a");
        instance1TokenA = rbox1.getCachedForkWindowOwnerToken(2) ?? "";
        instance1TokenB = rbox1.getCachedForkWindowOwnerToken(3) ?? "";
        assert.ok(instance1TokenA.length > 0 && instance1TokenB.length > 0);
        instance1Xvfb2Pid = dockerExec("tr -dc '0-9' </tmp/.X2-lock").trim();
        assert.match(instance1Xvfb2Pid, /^\d+$/);
      } finally {
        // Destroy Control-Plane Instance 1 while keeping the sandbox Docker container running!
        await fb1.dispose();
        pool1.close();
      }
    }

    // Verify sandbox container still has `:2` and `:3` running with Instance 1's tokens
    assert.equal(dockerExec("cat /tmp/sand-window-tokens.d/2").trim(), instance1TokenA);
    assert.equal(dockerExec("cat /tmp/sand-window-tokens.d/3").trim(), instance1TokenB);

    // =========================================================================
    // Phase 2A: Brand-new Control-Plane Instance 2A boots with the SAME `cursorDataDir`!
    //           Agent A, Agent B, and new Agent C sequentially request screens & run ops.
    // =========================================================================
    {
      const cfg2a = loadOpenGrokBotConfig({
        DATA_DIR: path.join(case2Root, "ogbs-data-2a"),
        JWT_SECRET: `jwt-case2-inst2a-${RUN_ID}`,
      });
      const pool2a = new WorkerPoolRegistry(cfg2a, {
        workers: [buildWorkerEndpoint()],
        defaultAgentUserId: 1,
      });
      const fb2a = createOpenForeverBoxService(pool2a, {
        cursorDataDir: sharedCursorDataDir,
        fallbackUserId: 1,
        remoteBoxOptions: { maxWindows: 4 },
      });

      try {
        for (const [agentId, expectedDisplay] of [
          ["agent-a", 2],
          ["agent-b", 3],
          ["agent-c", 4],
        ] as const) {
          const st = await fb2a.ensure(agentId);
          assert.equal(st.state, "running");
          assert.equal(
            fb2a.routingSandBox.getAgentWindowIndex(agentId),
            expectedDisplay,
            `Same-cursorDataDir restart: ${agentId} must bind display :${expectedDisplay}`,
          );

          const conn = await fb2a.box.ensureReady(ctx, agentId);
          const dispOut = await execShellOnAccessor(
            ctx,
            conn.remoteAccessor,
            'printf "%s" "$DISPLAY"',
          );
          assert.equal(dispOut.exitCode, 0);
          assert.equal(dispOut.stdout.trim(), `:${expectedDisplay}`);

          const shot = await fb2a.captureScreenshot(agentId);
          assert.equal(
            isValidPngOrWebpBytes(shot),
            true,
            `Same-cursorDataDir restart: ${agentId} screenshot on :${expectedDisplay} must succeed`,
          );
        }

        // Verify `:2` Xvfb PID & Instance 1's runtime marker on `:2` survived untouched!
        const connA2a = await fb2a.box.ensureReady(ctx, "agent-a");
        const markerRead2a = await execShellOnAccessor(
          ctx,
          connA2a.remoteAccessor,
          `cat '${runtimeMarkerPath}'`,
        );
        assert.equal(markerRead2a.stdout.trim(), `:2|${runtimeMarkerValue}`);
        assert.equal(dockerExec("tr -dc '0-9' </tmp/.X2-lock").trim(), instance1Xvfb2Pid);
      } finally {
        // Destroy Instance 2A while keeping `:2`, `:3`, `:4` ALL bound & running in the container!
        await fb2a.dispose();
        pool2a.close();
      }
    }

    // Confirm all 3 fork displays (`:2`, `:3`, `:4`) are currently bound in `/tmp/sand-window-tokens.d`
    const boundInContainerBefore2b = dockerExec("ls -1 /tmp/sand-window-tokens.d | sort")
      .trim()
      .split(/\s+/);
    assert.deepEqual(boundInContainerBefore2b, ["2", "3", "4"]);

    // =========================================================================
    // Phase 2B: Brand-new Control-Plane Instance 2B boots with a BRAND-NEW EMPTY `cursorDataDir`
    //           while `maxWindows: 4` (so `:2`, `:3`, `:4` are ALL already occupied in container!).
    //           Agent A, Agent B, and Agent C must STILL 100% succeed with ZERO
    //           `All screens on the shared computer are in use` / `SandBoxNoMonitorAvailableError`!
    // =========================================================================
    {
      assert.deepEqual(
        fs.readdirSync(emptyCursorDataDir),
        [],
        "emptyCursorDataDir must start completely empty",
      );

      const cfg2b = loadOpenGrokBotConfig({
        DATA_DIR: path.join(case2Root, "ogbs-data-2b"),
        JWT_SECRET: `jwt-case2-inst2b-${RUN_ID}`,
      });
      const pool2b = new WorkerPoolRegistry(cfg2b, {
        workers: [buildWorkerEndpoint()],
        defaultAgentUserId: 1,
      });
      const fb2b = createOpenForeverBoxService(pool2b, {
        cursorDataDir: emptyCursorDataDir,
        fallbackUserId: 1,
        remoteBoxOptions: { maxWindows: 4 },
      });

      try {
        const claimedDisplays = new Set<number>();
        for (const agentId of ["agent-a", "agent-b", "agent-c"] as const) {
          const st = await fb2b.ensure(agentId);
          assert.equal(st.state, "running");

          const assignedWin = fb2b.routingSandBox.getAgentWindowIndex(agentId);
          assert.ok(
            assignedWin !== undefined && assignedWin >= 2 && assignedWin <= 4,
            `Empty-cursorDataDir restart: ${agentId} must receive a valid fork screen in 2..4, got ${String(assignedWin)}`,
          );
          claimedDisplays.add(assignedWin);

          const conn = await fb2b.box.ensureReady(ctx, agentId);
          const dispOut = await execShellOnAccessor(
            ctx,
            conn.remoteAccessor,
            'printf "%s" "$DISPLAY"',
          );
          assert.equal(dispOut.exitCode, 0);
          assert.equal(dispOut.stdout.trim(), `:${assignedWin}`);

          const shot = await fb2b.captureScreenshot(agentId);
          assert.equal(
            isValidPngOrWebpBytes(shot),
            true,
            `Empty-cursorDataDir restart: ${agentId} screenshot on :${assignedWin} must succeed`,
          );
        }

        assert.deepEqual(
          [...claimedDisplays].sort((a, b) => a - b),
          [2, 3, 4],
          "All 3 pre-running fork displays (:2, :3, :4) must be cleanly reclaimed without error",
        );

        // Verify isolated seat assignments file was persisted under `emptyCursorDataDir`
        const persistedFile2b = path.join(
          emptyCursorDataDir,
          `window-assignments-${WORKER_ID}.json`,
        );
        assert.equal(fs.existsSync(persistedFile2b), true);
        const parsed2b = JSON.parse(fs.readFileSync(persistedFile2b, "utf8")) as {
          assignments: Record<string, number>;
        };
        assert.deepEqual(
          Object.keys(parsed2b.assignments).sort(),
          ["agent-a", "agent-b", "agent-c"],
        );
      } finally {
        await fb2b.dispose();
        pool2b.close();
      }
    }

    // Verify Host-A global `~/.sand-window-assignments.json` was NEVER polluted!
    const hostGlobalAssignmentsAfter = fs.existsSync(hostGlobalAssignmentsPath)
      ? fs.readFileSync(hostGlobalAssignmentsPath)
      : null;
    assert.deepEqual(
      hostGlobalAssignmentsAfter,
      hostGlobalAssignmentsBefore,
      "Host-A global ~/.sand-window-assignments.json must never be created or modified",
    );
  });
});
