import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const PORT_MIN = 24500;
const PORT_MAX = 29850;
const RESERVED_HOST_PORTS = new Set<number>([
  1337, 1338, 1339, 1340, 6080, 6081, 8443, 18443, 18789,
]);

const LOCAL_E4C9FC7_IMAGE =
  "public.ecr.aws/k0i0n2g5/cursorenvironments/universal:sand-box-e4c9fc7";

const PORTED_BUNDLE_REL_FILES = [
  "e4c9fc7-core.cjs",
  "e4c9fc7-core.d.ts",
  "e4c9fc7-core.d.cts",
  "agent-isolation/agent-store-worker.cjs",
  "extensions/content-search/search-index-worker.cjs",
  "diff-worker.js",
  "diff-patch-worker.js",
  "unified-diff-worker.js",
  "pdf-worker.js",
  "pdf.worker.mjs",
] as const;

const RAW_SAND_HOST_REL_FILES = [
  "host-main.cjs",
  "agent-isolation/agent-store-worker.cjs",
  "extensions/content-search/search-index-worker.cjs",
  "diff-worker.js",
  "diff-patch-worker.js",
  "unified-diff-worker.js",
  "pdf-worker.js",
  "pdf.worker.mjs",
] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 200,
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

async function allocateFreeLoopbackPort(exclude = new Set<number>()): Promise<number> {
  const span = PORT_MAX - PORT_MIN + 1;
  const startOffset = crypto.randomInt(0, span);
  for (let i = 0; i < span; i++) {
    const candidate = PORT_MIN + ((startOffset + i) % span);
    if (RESERVED_HOST_PORTS.has(candidate) || exclude.has(candidate)) {
      continue;
    }
    const isFree = await new Promise<boolean>((resolve) => {
      const probe = net.createServer();
      probe.once("error", () => resolve(false));
      probe.listen(candidate, "127.0.0.1", () => {
        probe.close(() => resolve(true));
      });
    });
    if (isFree) {
      assert.ok(candidate >= PORT_MIN && candidate <= PORT_MAX);
      assert.equal(RESERVED_HOST_PORTS.has(candidate), false);
      exclude.add(candidate);
      return candidate;
    }
  }
  throw new Error(`Unable to allocate free 127.0.0.1 port in ${PORT_MIN}..${PORT_MAX}`);
}

function runDocker(args: string[], timeoutMs = 120_000): string {
  return execFileSync("docker", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
}

function getContainerLogsSafe(name: string): string {
  try {
    return execFileSync("docker", ["logs", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
    });
  } catch (err: any) {
    return String(err?.stderr ?? err?.stdout ?? err?.message ?? "");
  }
}

function forceRemoveContainer(name: string): void {
  try {
    execFileSync("docker", ["rm", "-f", name], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    });
  } catch {
    // Already removed or never created
  }
}

function forceRemoveImage(tag: string): void {
  try {
    execFileSync("docker", ["rmi", "-f", tag], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20_000,
    });
  } catch {
    // Already removed or never built
  }
}

function hasLocalDockerImage(imageRef: string): boolean {
  try {
    execFileSync("docker", ["image", "inspect", imageRef], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    return true;
  } catch {
    return false;
  }
}

function chmodTreeWorldReadable(targetPath: string): void {
  const st = fs.statSync(targetPath);
  if (st.isDirectory()) {
    fs.chmodSync(targetPath, 0o755);
    for (const entry of fs.readdirSync(targetPath)) {
      chmodTreeWorldReadable(path.join(targetPath, entry));
    }
  } else {
    fs.chmodSync(targetPath, 0o644);
  }
}

function resolveMountablePortedDir(repoPortedDir: string, stagingRoot: string): string {
  const coreEntry = path.join(repoPortedDir, "e4c9fc7-core.cjs");
  assert.ok(
    fs.existsSync(coreEntry),
    `Missing extracted bundle ${coreEntry}; run 'npm run extract:core' first.`,
  );

  const isDirectlyReadableWithoutSymlinks = (dir: string): boolean => {
    try {
      if ((fs.statSync(dir).mode & 0o005) !== 0o005) {
        return false;
      }
      return PORTED_BUNDLE_REL_FILES.every((rel) => {
        const candidate = path.join(dir, rel);
        if (!fs.existsSync(candidate)) {
          return false;
        }
        const lst = fs.lstatSync(candidate);
        if (lst.isSymbolicLink()) {
          return false;
        }
        return (lst.mode & 0o004) === 0o004;
      });
    } catch {
      return false;
    }
  };

  if (isDirectlyReadableWithoutSymlinks(repoPortedDir)) {
    return repoPortedDir;
  }

  const canonicalDir = path.dirname(fs.realpathSync(coreEntry));
  if (isDirectlyReadableWithoutSymlinks(canonicalDir)) {
    return canonicalDir;
  }

  const stagedDir = path.join(stagingRoot, "ported-ro-staged");
  for (const rel of PORTED_BUNDLE_REL_FILES) {
    const realSrc = fs.realpathSync(path.join(repoPortedDir, rel));
    const dst = path.join(stagedDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(realSrc, dst);
  }
  chmodTreeWorldReadable(stagedDir);
  return stagedDir;
}

async function callConnectJson<T = Record<string, any>>(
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

async function verifyPkceAndCapabilities(baseUrl: string, adminPassword: string): Promise<void> {
  const sotRes = await fetch(`${baseUrl}/auth/use-mc-auth-sot`);
  assert.equal(sotRes.status, 200);
  assert.deepEqual(await sotRes.json(), { enabled: false });

  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const loginPage = await fetch(
    `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(uuid)}&mode=login&redirectTarget=sand`,
  );
  assert.equal(loginPage.status, 200);

  const pendingPoll = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(pendingPoll.status, 404, "Unapproved PKCE poll must return 404");

  const approveRes = await fetch(`${baseUrl}/loginDeepControl`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      uuid,
      challenge,
      password: adminPassword,
      action: "approve",
    }),
  });
  assert.equal(approveRes.status, 200);

  const okPoll = await fetch(
    `${baseUrl}/auth/poll?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`,
  );
  assert.equal(okPoll.status, 200);
  const tokens = (await okPoll.json()) as {
    accessToken: string;
    refreshToken: string;
    authId: string;
  };
  assert.ok(tokens.accessToken && tokens.accessToken.length > 20);
  assert.ok(tokens.refreshToken && tokens.refreshToken.length > 10);

  const me = await callConnectJson<{ authId: string }>(
    baseUrl,
    "aiserver.v1.DashboardService/GetMe",
    {},
    tokens.accessToken,
  );
  assert.equal(me.status, 200);
  assert.equal(me.data.authId, tokens.authId);

  const caps = await callConnectJson<{
    capabilities?: { temporalCreationEnabled?: boolean };
  }>(
    baseUrl,
    "aiserver.v1.GrokBotService/GetGrokBotRuntimeCapabilities",
    {},
    tokens.accessToken,
  );
  assert.equal(caps.status, 200);
  assert.equal(caps.data.capabilities?.temporalCreationEnabled, true);
}

function extractServiceSection(composeYaml: string, serviceName: string): string {
  const lines = composeYaml.split(/\r?\n/);
  const headerRe = new RegExp(`^  ${serviceName}:\\s*$`);
  const startIdx = lines.findIndex((l) => headerRe.test(l));
  assert.notEqual(startIdx, -1, `Missing service '${serviceName}' in docker-compose.example.yml`);
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^  [a-zA-Z0-9_-]+:\s*$/.test(line) || /^[a-zA-Z0-9_-]+:\s*$/.test(line)) {
      endIdx = i;
      break;
    }
  }
  return lines.slice(startIdx, endIdx).join("\n");
}

function extractVolumeMounts(serviceBlock: string): string[] {
  const lines = serviceBlock.split(/\r?\n/);
  const volIdx = lines.findIndex((l) => /^    volumes:\s*$/.test(l));
  if (volIdx === -1) {
    return [];
  }
  const mounts: string[] = [];
  for (let i = volIdx + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^\s*#/.test(line) || line.trim().length === 0) {
      continue;
    }
    if (/^    [a-zA-Z0-9_-]+:/.test(line)) {
      break;
    }
    const match = line.match(/^\s*-\s*["']?([^"'\s]+)["']?/);
    if (match?.[1]) {
      mounts.push(match[1]);
    }
  }
  return mounts;
}

describe("M5-T3A: Production Dockerfile, Zero-Proprietary Layer Isolation, Compose Topology & Live Container Health/RPC", () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const testImageTag = `ogbs-m5-t3a-test:${runId}`;
  const trackedContainers = new Set<string>();
  const allocatedPorts = new Set<number>();
  let tmpRoot = "";
  let mountablePortedDir = "";

  const registerContainer = (name: string): string => {
    trackedContainers.add(name);
    return name;
  };

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ogbs-m5-docker-${runId}-`));
    fs.chmodSync(tmpRoot, 0o755);
    mountablePortedDir = resolveMountablePortedDir(path.join(REPO_ROOT, "src", "ported"), tmpRoot);

    runDocker(["build", "-t", testImageTag, "-f", "Dockerfile", "."], 180_000);
  });

  after(() => {
    for (const containerName of trackedContainers) {
      forceRemoveContainer(containerName);
    }
    trackedContainers.clear();
    forceRemoveImage(testImageTag);
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("audits .dockerignore, Dockerfile, and docker-compose.example.yml zero-shared-disk topology", () => {
    const dockerignore = fs.readFileSync(path.join(REPO_ROOT, ".dockerignore"), "utf8");
    const ignoreLines = dockerignore
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));

    for (const requiredRule of [
      ".git",
      "node_modules",
      "data",
      "artifacts",
      "src/ported/*",
      "src/ported/e4c9fc7-core.cjs",
      "!src/ported/*.d.ts",
      "!src/ported/*.d.cts",
    ]) {
      assert.ok(
        ignoreLines.includes(requiredRule),
        `Expected .dockerignore to include rule '${requiredRule}'`,
      );
    }
    assert.ok(
      ignoreLines.indexOf("!src/ported/*.d.ts") > ignoreLines.indexOf("src/ported/*") &&
        ignoreLines.indexOf("!src/ported/*.d.cts") >
          ignoreLines.indexOf("src/ported/e4c9fc7-core.cjs"),
      "TypeScript declaration exceptions (!src/ported/*.d.ts / *.d.cts) must follow src/ported/* exclusions",
    );

    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    assert.match(dockerfile, /^FROM\s+node:22-bookworm-slim/m);
    assert.match(dockerfile, /\bbubblewrap\b/);
    assert.match(dockerfile, /\bca-certificates\b/);
    assert.match(dockerfile, /^USER\s+node\s*$/m);
    assert.match(dockerfile, /^HEALTHCHECK\b.*\/healthz/ms);
    assert.match(dockerfile, /tools\/extract-e4c9fc7\.mjs/);
    assert.match(dockerfile, /E4C9FC7_SOURCE_DIR/);
    assert.match(dockerfile, /\/app\/ported-cache/);
    assert.match(dockerfile, /--experimental-transform-types/);
    assert.match(dockerfile, /src\/ogbs\/index\.ts/);

    const compose = fs.readFileSync(path.join(REPO_ROOT, "docker-compose.example.yml"), "utf8");
    const ogbsBlock = extractServiceSection(compose, "opengrokbot-service");
    const sandBlock = extractServiceSection(compose, "sand-worker");

    // Control-plane service checks
    assert.match(ogbsBlock, /8443\}?:8443/);
    assert.match(ogbsBlock, /ADMIN_LOGIN_PASSWORD:/);
    assert.match(ogbsBlock, /OPENAI_BASE_URL:/);
    assert.match(ogbsBlock, /OPENAI_API_KEY:/);
    assert.match(ogbsBlock, /OPENAI_MODEL:/);
    assert.match(ogbsBlock, /ACP_COMMAND:/);
    assert.match(ogbsBlock, /SANDBOX_EXEC_URL:\s*"http:\/\/sand-worker:1337"/);
    assert.match(ogbsBlock, /SANDBOX_WINDOW_ROUTER_URL:\s*"http:\/\/sand-worker:1339"/);
    assert.match(ogbsBlock, /SANDBOX_GATEWAY_URL:\s*"http:\/\/sand-worker:1340"/);
    assert.match(ogbsBlock, /SANDBOX_VNC_URL:\s*"http:\/\/sand-worker:6080"/);
    assert.match(ogbsBlock, /SANDBOX_FORK_VNC_URL:\s*"http:\/\/sand-worker:6081"/);

    // Official sand-worker checks: private internal expose only, zero host ports, zero shared disk
    assert.match(
      sandBlock,
      /image:\s*public\.ecr\.aws\/k0i0n2g5\/cursorenvironments\/universal:sand-box-latest/,
    );
    assert.equal(/^    ports:\s*$/m.test(sandBlock), false, "sand-worker must not publish host ports");
    for (const internalPort of ["1337", "1339", "1340", "6080", "6081"]) {
      assert.match(
        sandBlock,
        new RegExp(`-\\s*["']?${internalPort}["']?`),
        `sand-worker must expose port ${internalPort} on internal backend network`,
      );
    }
    assert.match(sandBlock, /SAND_EXEC_PEER_TOKEN:/);
    assert.match(sandBlock, /SAND_GATEWAY_BIND_HOST:\s*"0\.0\.0\.0"/);
    assert.match(sandBlock, /SAND_GATEWAY_TOKEN:/);
    assert.match(compose, /ogbs-sand-backend:\s*\n(?:\s+#.*\n|\s+driver:.*\n)*\s+internal:\s*true/);

    const ogbsSources = extractVolumeMounts(ogbsBlock).map((m) => m.split(":")[0] ?? m);
    const sandSources = extractVolumeMounts(sandBlock).map((m) => m.split(":")[0] ?? m);
    assert.ok(ogbsSources.includes("ogbs-data"), "opengrokbot-service must mount isolated ogbs-data volume");
    const sharedVolumes = ogbsSources.filter((src) => sandSources.includes(src));
    assert.deepEqual(
      sharedVolumes,
      [],
      `opengrokbot-service and sand-worker must share ZERO disk volumes (found: ${sharedVolumes.join(", ")})`,
    );
  });

  it("verifies built image contains zero proprietary runtime files, runs as non-root Node 22+, and includes bwrap & ca-certificates", () => {
    const probeName = registerContainer(`ogbs-m5-probe-${runId}`);
    const bwrapName = registerContainer(`ogbs-m5-bwrap-${runId}`);
    try {
      const probeJson = runDocker([
        "run",
        "--rm",
        "--name",
        probeName,
        testImageTag,
        "node",
        "--experimental-transform-types",
        "-e",
        [
          'import fs from "node:fs";',
          'import { DatabaseSync } from "node:sqlite";',
          "const db = new DatabaseSync(':memory:');",
          "db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (42);');",
          "const row = db.prepare('SELECT id FROM t').get() as { id: number };",
          "db.close();",
          "console.log(JSON.stringify({",
          "  nodeVersion: process.versions.node,",
          "  uid: process.getuid?.() ?? -1,",
          "  gid: process.getgid?.() ?? -1,",
          "  sqliteRowId: row.id,",
          "  hasProprietaryCore: fs.existsSync('/app/src/ported/e4c9fc7-core.cjs'),",
          "  hasDts: fs.existsSync('/app/src/ported/e4c9fc7-core.d.ts'),",
          "  hasDcts: fs.existsSync('/app/src/ported/e4c9fc7-core.d.cts'),",
          "  hasIndexTs: fs.existsSync('/app/src/ogbs/index.ts'),",
          "  hasGitDir: fs.existsSync('/app/.git'),",
          "  hasArtifactsDir: fs.existsSync('/app/artifacts'),",
          "  hasCaCerts: fs.existsSync('/etc/ssl/certs/ca-certificates.crt'),",
          "}));",
        ].join(" "),
      ]);

      const report = JSON.parse(probeJson.trim()) as {
        nodeVersion: string;
        uid: number;
        gid: number;
        sqliteRowId: number;
        hasProprietaryCore: boolean;
        hasDts: boolean;
        hasDcts: boolean;
        hasIndexTs: boolean;
        hasGitDir: boolean;
        hasArtifactsDir: boolean;
        hasCaCerts: boolean;
      };

      const major = Number.parseInt(report.nodeVersion.split(".")[0] ?? "0", 10);
      assert.ok(major >= 22, `Expected Node 22+, got ${report.nodeVersion}`);
      assert.ok(report.uid > 0, `Container must run as non-root UID, got ${report.uid}`);
      assert.equal(report.sqliteRowId, 42);
      assert.equal(
        report.hasProprietaryCore,
        false,
        "Proprietary e4c9fc7-core.cjs must NEVER be baked into image layers",
      );
      assert.equal(report.hasDts, true);
      assert.equal(report.hasDcts, true);
      assert.equal(report.hasIndexTs, true);
      assert.equal(report.hasGitDir, false);
      assert.equal(report.hasArtifactsDir, false);
      assert.equal(report.hasCaCerts, true);

      const bwrapOut = runDocker(["run", "--rm", "--name", bwrapName, testImageTag, "bwrap", "--version"]);
      assert.match(bwrapOut, /bubblewrap/i);

      const failFastName = registerContainer(`ogbs-m5-failfast-${runId}`);
      try {
        assert.throws(
          () => runDocker(["run", "--rm", "--name", failFastName, testImageTag]),
          /Missing extracted runtime core/,
        );
      } finally {
        forceRemoveContainer(failFastName);
      }
    } finally {
      forceRemoveContainer(probeName);
      forceRemoveContainer(bwrapName);
    }
  });

  it("boots live container with read-only src/ported volume (Mode 2) and passes HEALTHCHECK, /healthz, Mode A PKCE, and GetGrokBotRuntimeCapabilities", async () => {
    const hostPort = await allocateFreeLoopbackPort(allocatedPorts);
    const containerName = registerContainer(`ogbs-m5-mode2-${runId}`);
    const adminPassword = `m5-mode2-pw-${runId}`;
    const dataDir = path.join(tmpRoot, "mode2-data");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.chmodSync(dataDir, 0o777);

    const baseUrl = `http://127.0.0.1:${hostPort}`;

    try {
      runDocker([
        "run",
        "-d",
        "--name",
        containerName,
        "-p",
        `127.0.0.1:${hostPort}:8443`,
        "-v",
        `${mountablePortedDir}:/app/src/ported:ro`,
        "-v",
        `${dataDir}:/data`,
        "-e",
        `PUBLIC_BASE_URL=${baseUrl}`,
        "-e",
        `ADMIN_LOGIN_PASSWORD=${adminPassword}`,
        "--health-interval=2s",
        "--health-timeout=3s",
        "--health-start-period=1s",
        "--health-retries=3",
        testImageTag,
      ]);

      try {
        await waitFor(
          async () => {
            const res = await fetch(`${baseUrl}/healthz`);
            if (res.status !== 200) {
              return false;
            }
            const body = (await res.json()) as { ok?: boolean; service?: string };
            return body.ok === true && body.service === "open-grokbot-service";
          },
          20_000,
          200,
          "Mode 2 container /healthz 200 OK",
        );
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nContainer logs:\n${getContainerLogsSafe(containerName)}`,
        );
      }

      await waitFor(
        () => {
          const status = runDocker([
            "inspect",
            "--format",
            "{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}",
            containerName,
          ]).trim();
          return status === "healthy";
        },
        15_000,
        300,
        "Docker HEALTHCHECK status === healthy",
      );

      // Confirm /app/src/ported inside container is strictly read-only
      const roCheck = runDocker([
        "exec",
        containerName,
        "sh",
        "-c",
        "touch /app/src/ported/.ro-write-test 2>/dev/null && echo WRITABLE || echo READONLY",
      ]).trim();
      assert.equal(roCheck, "READONLY");

      // Full Mode A PKCE login + ConnectRPC GetGrokBotRuntimeCapabilities verification
      await verifyPkceAndCapabilities(baseUrl, adminPassword);

      assert.equal(fs.existsSync(path.join(dataDir, "auth.db")), true);
      assert.equal(fs.existsSync(path.join(dataDir, "transcript-ledger.db")), true);
    } finally {
      forceRemoveContainer(containerName);
    }
  });

  it("boots live container via automatic startup extraction / /app/ported-cache hydration (Mode 1) and serves ConnectRPC", async () => {
    const hostPort = await allocateFreeLoopbackPort(allocatedPorts);
    const containerName = registerContainer(`ogbs-m5-mode1-${runId}`);
    const adminPassword = `m5-mode1-pw-${runId}`;
    const dataDir = path.join(tmpRoot, "mode1-data");
    const cacheDir = path.join(tmpRoot, "mode1-ported-cache");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.chmodSync(dataDir, 0o777);
    fs.chmodSync(cacheDir, 0o777);

    const baseUrl = `http://127.0.0.1:${hostPort}`;
    const extraRunArgs: string[] = [];

    if (hasLocalDockerImage(LOCAL_E4C9FC7_IMAGE)) {
      const rawSandHostDir = path.join(tmpRoot, "raw-sand-host");
      fs.mkdirSync(rawSandHostDir, { recursive: true });
      const donorContainer = registerContainer(`ogbs-m5-donor-${runId}`);
      try {
        runDocker(["create", "--name", donorContainer, LOCAL_E4C9FC7_IMAGE]);
        for (const rel of RAW_SAND_HOST_REL_FILES) {
          const destPath = path.join(rawSandHostDir, rel);
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          runDocker(["cp", `${donorContainer}:/opt/sand/sand-host/${rel}`, destPath]);
        }
      } finally {
        forceRemoveContainer(donorContainer);
      }
      chmodTreeWorldReadable(rawSandHostDir);
      extraRunArgs.push(
        "-v",
        `${rawSandHostDir}:/opt/sand/sand-host:ro`,
        "-e",
        "E4C9FC7_SOURCE_DIR=/opt/sand/sand-host",
      );
    } else {
      // Fallback when local sand-box-e4c9fc7 image is unavailable: pre-populate /app/ported-cache
      for (const rel of PORTED_BUNDLE_REL_FILES) {
        const src = path.join(mountablePortedDir, rel);
        const dst = path.join(cacheDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
      chmodTreeWorldReadable(cacheDir);
      fs.chmodSync(cacheDir, 0o777);
    }

    try {
      runDocker([
        "run",
        "-d",
        "--name",
        containerName,
        "-p",
        `127.0.0.1:${hostPort}:8443`,
        "-v",
        `${cacheDir}:/app/ported-cache`,
        "-v",
        `${dataDir}:/data`,
        ...extraRunArgs,
        "-e",
        `PUBLIC_BASE_URL=${baseUrl}`,
        "-e",
        `ADMIN_LOGIN_PASSWORD=${adminPassword}`,
        testImageTag,
      ]);

      try {
        await waitFor(
          async () => {
            const res = await fetch(`${baseUrl}/healthz`);
            if (res.status !== 200) {
              return false;
            }
            const body = (await res.json()) as { ok?: boolean };
            return body.ok === true;
          },
          25_000,
          200,
          "Mode 1 container /healthz 200 OK",
        );
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nContainer logs:\n${getContainerLogsSafe(containerName)}`,
        );
      }

      assert.equal(
        fs.existsSync(path.join(cacheDir, "e4c9fc7-core.cjs")),
        true,
        "Mode 1 startup must populate /app/ported-cache/e4c9fc7-core.cjs",
      );

      await verifyPkceAndCapabilities(baseUrl, adminPassword);
    } finally {
      forceRemoveContainer(containerName);
    }
  });
});
