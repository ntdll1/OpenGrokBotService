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
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier, "utf8").digest("base64url");
  const uuid = crypto.randomUUID();

  const loginPage = await fetch(
    `${baseUrl}/loginDeepControl?challenge=${encodeURIComponent(challenge)}&uuid=${encodeURIComponent(uuid)}&mode=login&redirectTarget=sand`,
  );
  assert.equal(loginPage.status, 200);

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

describe("V051-F4: Fly.io Single-Volume (/data/ported-cache) Hydration, SAND_SUPERVISOR_ENABLED=0 & Deployment Docs", () => {
  const runId = crypto.randomBytes(4).toString("hex");
  const testImageTag = `ogbs-v051-f4-test:${runId}`;
  const trackedContainers = new Set<string>();
  const allocatedPorts = new Set<number>();
  let tmpRoot = "";
  let realCorePath = "";

  const registerContainer = (name: string): string => {
    trackedContainers.add(name);
    return name;
  };

  before(() => {
    const repoCoreCandidate = path.join(REPO_ROOT, "src", "ported", "e4c9fc7-core.cjs");
    assert.ok(
      fs.existsSync(repoCoreCandidate),
      `Missing ${repoCoreCandidate}; run 'npm run extract:core' first.`,
    );
    realCorePath = fs.realpathSync(repoCoreCandidate);

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ogbs-v051-fly-${runId}-`));
    fs.chmodSync(tmpRoot, 0o755);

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

  it("audits Dockerfile single-volume entrypoint logic, compose SAND_SUPERVISOR_ENABLED=0, and README Fly.io + desktop isolation guides", () => {
    const dockerfile = fs.readFileSync(path.join(REPO_ROOT, "Dockerfile"), "utf8");
    assert.match(dockerfile, /DATA_CACHE_DIR="\$\{DATA_ROOT%\/\}\/ported-cache"/);
    assert.match(dockerfile, /OGBS_PORTED_CACHE_DIR:-\/app\/ported-cache/);
    assert.match(dockerfile, /OGBS_ALLOW_PRIVATE_CORE_BAKE=0/);

    const compose = fs.readFileSync(path.join(REPO_ROOT, "docker-compose.example.yml"), "utf8");
    assert.match(compose, /SAND_SUPERVISOR_ENABLED:\s*"0"/);
    assert.match(compose, /\/box-gateway\/\*/);

    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    assert.match(readme, /Fly\.io/i);
    assert.match(readme, /ogbs-svc\.fly\.dev/);
    assert.match(readme, /ogbs-sand\.flycast/);
    assert.match(readme, /\/data\/ported-cache/);
    assert.match(readme, /SAND_SUPERVISOR_ENABLED\s*=\s*"?0"?/);
    assert.match(readme, /\$env:APPDATA/);
    assert.match(readme, /\$env:LOCALAPPDATA/);
    assert.match(readme, /--user-data-dir/);
    assert.match(readme, /Copy link/);
  });

  it("boots healthy container with ONLY a single -v <tmpDataDir>:/data mount pre-seeded solely with /data/ported-cache/e4c9fc7-core.cjs", async () => {
    const hostPort = await allocateFreeLoopbackPort(allocatedPorts);
    const containerName = registerContainer(`ogbs-v051-singlevol-${runId}`);
    const adminPassword = `v051-fly-pw-${runId}`;

    const tmpDataDir = path.join(tmpRoot, "fly-single-data");
    const singleVolPortedCache = path.join(tmpDataDir, "ported-cache");
    fs.mkdirSync(singleVolPortedCache, { recursive: true });
    fs.copyFileSync(realCorePath, path.join(singleVolPortedCache, "e4c9fc7-core.cjs"));
    chmodTreeWorldReadable(tmpDataDir);
    fs.chmodSync(tmpDataDir, 0o777);
    fs.chmodSync(singleVolPortedCache, 0o777);

    // Precondition: ONLY e4c9fc7-core.cjs is placed inside <tmpDataDir>/ported-cache/
    assert.deepEqual(fs.readdirSync(singleVolPortedCache), ["e4c9fc7-core.cjs"]);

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
        `${tmpDataDir}:/data`,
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
          "Single-volume /data container /healthz 200 OK",
        );
      } catch (err) {
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}\nContainer logs:\n${getContainerLogsSafe(containerName)}`,
        );
      }

      // Confirm strictly ONE volume mount (/data) is attached to the container (Fly.io constraint)
      const mountsJson = runDocker([
        "inspect",
        "--format",
        "{{json .Mounts}}",
        containerName,
      ]).trim();
      const mounts = JSON.parse(mountsJson) as Array<{ Destination: string }>;
      assert.deepEqual(
        mounts.map((m) => m.Destination),
        ["/data"],
        "Container must run with ONLY the single /data volume mounted",
      );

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
        "Single-volume container HEALTHCHECK === healthy",
      );

      await verifyPkceAndCapabilities(baseUrl, adminPassword);

      // SQLite state and ported-cache coexist cleanly on the single /data volume
      assert.equal(fs.existsSync(path.join(tmpDataDir, "auth.db")), true);
      assert.equal(fs.existsSync(path.join(tmpDataDir, "transcript-ledger.db")), true);
      assert.equal(
        fs.existsSync(path.join(tmpDataDir, "ported-cache", "e4c9fc7-core.cjs")),
        true,
      );
    } finally {
      forceRemoveContainer(containerName);
    }
  });

  it("backs up E4C9FC7_SOURCE_DIR extraction into /data/ported-cache and re-hydrates a replacement container from /data alone", async () => {
    if (!hasLocalDockerImage(LOCAL_E4C9FC7_IMAGE)) {
      return;
    }

    const rawSandHostDir = path.join(tmpRoot, "raw-sand-host");
    fs.mkdirSync(rawSandHostDir, { recursive: true });
    const donorContainer = registerContainer(`ogbs-v051-donor-${runId}`);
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

    const persistentDataDir = path.join(tmpRoot, "fly-persisted-data");
    fs.mkdirSync(persistentDataDir, { recursive: true });
    fs.chmodSync(persistentDataDir, 0o777);

    // Phase 1: Boot with E4C9FC7_SOURCE_DIR + single writable /data volume (no /app/ported-cache mount)
    const port1 = await allocateFreeLoopbackPort(allocatedPorts);
    const container1 = registerContainer(`ogbs-v051-seed-${runId}`);
    const adminPassword = `v051-persist-pw-${runId}`;
    const baseUrl1 = `http://127.0.0.1:${port1}`;

    try {
      runDocker([
        "run",
        "-d",
        "--name",
        container1,
        "-p",
        `127.0.0.1:${port1}:8443`,
        "-v",
        `${persistentDataDir}:/data`,
        "-v",
        `${rawSandHostDir}:/opt/sand/sand-host:ro`,
        "-e",
        "E4C9FC7_SOURCE_DIR=/opt/sand/sand-host",
        "-e",
        `PUBLIC_BASE_URL=${baseUrl1}`,
        "-e",
        `ADMIN_LOGIN_PASSWORD=${adminPassword}`,
        testImageTag,
      ]);

      await waitFor(
        async () => {
          const res = await fetch(`${baseUrl1}/healthz`);
          if (res.status !== 200) return false;
          const body = (await res.json()) as { ok?: boolean };
          return body.ok === true;
        },
        25_000,
        200,
        "Seed container /healthz 200 OK",
      );

      assert.equal(
        fs.existsSync(path.join(persistentDataDir, "ported-cache", "e4c9fc7-core.cjs")),
        true,
        "E4C9FC7_SOURCE_DIR startup extraction must automatically back up bundle into /data/ported-cache",
      );
    } finally {
      forceRemoveContainer(container1);
    }

    // Phase 2: Replace container (simulating `fly deploy`) mounting ONLY -v persistentDataDir:/data
    const port2 = await allocateFreeLoopbackPort(allocatedPorts);
    const container2 = registerContainer(`ogbs-v051-rehydrate-${runId}`);
    const baseUrl2 = `http://127.0.0.1:${port2}`;

    try {
      runDocker([
        "run",
        "-d",
        "--name",
        container2,
        "-p",
        `127.0.0.1:${port2}:8443`,
        "-v",
        `${persistentDataDir}:/data`,
        "-e",
        `PUBLIC_BASE_URL=${baseUrl2}`,
        "-e",
        `ADMIN_LOGIN_PASSWORD=${adminPassword}`,
        testImageTag,
      ]);

      await waitFor(
        async () => {
          const res = await fetch(`${baseUrl2}/healthz`);
          if (res.status !== 200) return false;
          const body = (await res.json()) as { ok?: boolean };
          return body.ok === true;
        },
        20_000,
        200,
        "Rehydrated single-volume container /healthz 200 OK",
      );

      await verifyPkceAndCapabilities(baseUrl2, adminPassword);
    } finally {
      forceRemoveContainer(container2);
    }

    // Phase 3: Single /data volume pre-seeded with raw /data/ported-cache/host-main.cjs (no e4c9fc7-core.cjs yet)
    const rawOnVolumeDataDir = path.join(tmpRoot, "fly-raw-hostmain-data");
    const rawOnVolumeCacheDir = path.join(rawOnVolumeDataDir, "ported-cache");
    fs.mkdirSync(rawOnVolumeCacheDir, { recursive: true });
    for (const rel of RAW_SAND_HOST_REL_FILES) {
      const src = path.join(rawSandHostDir, rel);
      const dst = path.join(rawOnVolumeCacheDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    chmodTreeWorldReadable(rawOnVolumeDataDir);
    fs.chmodSync(rawOnVolumeDataDir, 0o777);
    fs.chmodSync(rawOnVolumeCacheDir, 0o777);

    const port3 = await allocateFreeLoopbackPort(allocatedPorts);
    const container3 = registerContainer(`ogbs-v051-rawhostmain-${runId}`);
    const baseUrl3 = `http://127.0.0.1:${port3}`;

    try {
      runDocker([
        "run",
        "-d",
        "--name",
        container3,
        "-p",
        `127.0.0.1:${port3}:8443`,
        "-v",
        `${rawOnVolumeDataDir}:/data`,
        "-e",
        `PUBLIC_BASE_URL=${baseUrl3}`,
        "-e",
        `ADMIN_LOGIN_PASSWORD=${adminPassword}`,
        testImageTag,
      ]);

      await waitFor(
        async () => {
          const res = await fetch(`${baseUrl3}/healthz`);
          if (res.status !== 200) return false;
          const body = (await res.json()) as { ok?: boolean };
          return body.ok === true;
        },
        25_000,
        200,
        "Raw /data/ported-cache/host-main.cjs container /healthz 200 OK",
      );

      assert.equal(
        fs.existsSync(path.join(rawOnVolumeCacheDir, "e4c9fc7-core.cjs")),
        true,
        "Raw /data/ported-cache/host-main.cjs extraction must cache e4c9fc7-core.cjs onto /data/ported-cache",
      );
      await verifyPkceAndCapabilities(baseUrl3, adminPassword);
    } finally {
      forceRemoveContainer(container3);
    }
  });
});
